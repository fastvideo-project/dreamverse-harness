/** Persistent user skill bundles, validated before an atomic directory install. */
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { unzipSync } from 'fflate'
import { parse } from 'yaml'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { answer, ApiRequestError } from './api.ts'

/** Resource limits applied before archive extraction and installation. */
export interface UserSkillLimits {
  /** Maximum compressed upload size. */
  uploadBytes: number
  /** Maximum total uncompressed bundle size. */
  extractedBytes: number
  /** Maximum number of archive entries. */
  files: number
}

/** Metadata of a saved, user-invocable skill. */
export interface SavedSkill {
  name: string
  description: string
  modelInvocable: boolean
  /** Plugin name for a skill imported as part of a group. */
  plugin?: string
}

/** @throws ApiRequestError `400 invalid_skill` with the given message. */
function invalid(message: string): never {
  throw new ApiRequestError(400, message, 'invalid_skill')
}

/** Validate SKILL.md: UTF-8, YAML frontmatter, name, description, invocation flags, and nonempty instructions. */
function metadata(bytes: Uint8Array): SavedSkill {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return invalid('SKILL.md must be UTF-8 text') }
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(text)
  if (match === null) return invalid('SKILL.md needs YAML frontmatter with name and description')
  let data: unknown
  try { data = parse(match[1] ?? '') }
  catch { return invalid('SKILL.md has invalid YAML frontmatter') }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return invalid('Skill metadata must be a YAML object')
  const fields = data as Record<string, unknown>
  if (typeof fields['name'] !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(fields['name']) || fields['name'].length > 100) {
    return invalid('Skill name must use lowercase letters, numbers and hyphens (up to 100 characters)')
  }
  if (typeof fields['description'] !== 'string' || fields['description'].trim() === '') return invalid('Skill description is required')
  if ((match[2] ?? '').trim() === '') return invalid('Skill instructions cannot be empty')
  for (const key of ['user-invocable', 'disable-model-invocation']) {
    if (fields[key] !== undefined && typeof fields[key] !== 'boolean') return invalid(`${key} must be a boolean`)
  }
  if (fields['userInvocable'] !== undefined || fields['disableModelInvocation'] !== undefined) return invalid('Use user-invocable and disable-model-invocation in frontmatter')
  if (fields['user-invocable'] === false) return invalid('Uploaded skills must allow user invocation')
  return { name: fields['name'], description: fields['description'].trim(), modelInvocable: fields['disable-model-invocation'] !== true }
}

/** Result of importing a skill selection. */
export interface SkillImport {
  skills: SavedSkill[]
  plugin?: string
}

interface SkillBundle {
  skill: SavedSkill
  prefix: string
  files: [string, Uint8Array][]
}

function unpack(
  filename: string, bytes: Uint8Array, limits: UserSkillLimits, budget: { entries: number; bytes: number },
): Record<string, Uint8Array> {
  if (bytes.length > limits.uploadBytes) return invalid('Skill upload is too large')
  let files: Record<string, Uint8Array>
  if (filename.toLowerCase().endsWith('.md')) {
    if (++budget.entries > limits.files) return invalid('Skill upload contains too many entries')
    files = { 'SKILL.md': bytes }
  } else if (filename.toLowerCase().endsWith('.zip')) {
    let declaredBytes = 0
    const seen = new Set<string>()
    try {
      files = unzipSync(bytes, { filter: (file) => {
        if (++budget.entries > limits.files) return invalid('Skill archive contains too many entries')
        if (file.name.startsWith('__MACOSX/') || file.name.split('/').some(part => part.startsWith('._') || part === '.DS_Store')) return false
        if (file.name.startsWith('/') || file.name.includes('\\') || file.name.includes(':') || file.name.includes('\0')
          || file.name.split('/').some(part => part === '..' || part === '.')) return invalid('Skill archive contains an unsafe path')
        if (seen.has(file.name)) return invalid('Skill archive contains duplicate paths')
        seen.add(file.name)
        declaredBytes += file.originalSize
        if (budget.bytes + declaredBytes > limits.extractedBytes) return invalid('Extracted skill bundle is too large')
        return !file.name.endsWith('/')
      } })
    } catch (error) {
      if (error instanceof ApiRequestError) throw error
      return invalid('Could not read the skill ZIP archive')
    }
  } else return invalid('Upload a Markdown file or ZIP skill bundle')
  const totalBytes = Object.values(files).reduce((sum, value) => sum + value.length, 0)
  budget.bytes += totalBytes
  if (budget.bytes > limits.extractedBytes) return invalid('Extracted skill bundle is too large')
  return files
}

function isInstruction(path: string): boolean {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase() === 'skill.md'
}

function bundles(files: Record<string, Uint8Array>): SkillBundle[] {
  const instructions = Object.entries(files).filter(([path]) => isInstruction(path)).sort(([a], [b]) => a.localeCompare(b))
  if (instructions.length === 0) return invalid('SKILL.md is missing')
  const prefixes = new Set<string>()
  const items = instructions.map(([path, content]) => {
    const prefix = path.slice(0, path.lastIndexOf('/') + 1)
    if (prefixes.has(prefix)) return invalid('Each skill folder must contain exactly one SKILL.md, regardless of capitalization')
    prefixes.add(prefix)
    return { skill: metadata(content), prefix, files: [] as SkillBundle['files'] }
  })
  for (const entry of Object.entries(files)) {
    const owners = items.filter(item => entry[0].startsWith(item.prefix))
    const owner = owners[0]
    if (owner === undefined) return invalid(`File ${JSON.stringify(entry[0])} is outside all skill folders`)
    if (owners.length > 1) return invalid(`File ${JSON.stringify(entry[0])} belongs to nested skill folders. Give each skill its own non-nested folder.`)
    const local = entry[0].slice(owner.prefix.length)
    if (local.split('/').some(part => part === '')) return invalid('Skill archive contains an invalid path')
    owner.files.push([local.toLowerCase() === 'skill.md' ? 'SKILL.md' : local, entry[1]])
  }
  return items
}

async function writeBundle(directory: string, bundle: SkillBundle): Promise<void> {
  for (const [path, bytes] of bundle.files) {
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
  }
}

async function skillDirectories(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function readSkills(directory: string, plugin?: string): Promise<SavedSkill[]> {
  const skills = await Promise.all((await skillDirectories(directory)).map(async (name) => {
    try {
      const skill = metadata(await readFile(join(directory, name, 'SKILL.md')))
      return plugin === undefined ? skill : { ...skill, plugin }
    } catch (error) {
      if (error instanceof ApiRequestError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }))
  return skills.filter(skill => skill !== undefined)
}

/** Disk-backed user library; restarting the application preserves every installed bundle. */
export class UserSkillStore {
  /** @param directory - root also scanned by the DreamVerse preset's filesystem skill provider.
   * @param limits - upload and extraction bounds.
   * @param ensureAvailable - optional registry collision check before publishing files.
   * @param mountPlugin - activates a committed plugin before the upload succeeds.
   * @param unmountPlugin - removes the registration after the last member is deleted.
   */
  constructor(
    readonly directory: string,
    readonly limits: UserSkillLimits,
    private readonly ensureAvailable?: (name: string) => Promise<void>,
    private readonly mountPlugin?: (path: string, name: string) => Promise<void>,
    private readonly unmountPlugin?: (name: string) => Promise<void>,
  ) {}

  private previous: Promise<void> = Promise.resolve()

  private get pluginsDirectory(): string { return join(this.directory, '.plugins') }

  /** @returns installed plugin names and their absolute skill roots. */
  async plugins(): Promise<{ name: string; path: string }[]> {
    return (await skillDirectories(this.pluginsDirectory)).map(name => ({ name, path: join(this.pluginsDirectory, name) }))
  }

  /** @returns standalone and plugin skills in name order. */
  list(): Promise<SavedSkill[]> {
    return this.commit(() => this.readLibrary())
  }

  private async readLibrary(): Promise<SavedSkill[]> {
    const plugins = await this.plugins()
    const groups = await Promise.all([readSkills(this.directory), ...plugins.map(({ path, name }) => readSkills(path, name))])
    return groups.flat().sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Install one Markdown file or ZIP bundle without replacing an existing skill.
   * @param filename - original upload name, used only to select its format.
   * @param bytes - uploaded contents.
   * @returns saved metadata after all files are committed.
   * @throws ApiRequestError for malformed, oversized or duplicate bundles.
   */
  async install(filename: string, bytes: Uint8Array): Promise<SavedSkill> {
    const files = unpack(filename, bytes, this.limits, { entries: 0, bytes: 0 })
    const items = bundles(files)
    const [bundle] = items
    if (bundle === undefined || items.length !== 1) {
      return invalid('Upload one skill bundle containing exactly one SKILL.md')
    }
    return this.commit(async () => {
      await this.checkNames([bundle])
      await this.publishStandalone(bundle)
      return bundle.skill
    })
  }

  /** Import a selection as one plugin when it contains multiple skills.
   * @param uploads - Markdown and ZIP files within the request size limit.
   * @returns saved skills and their plugin name when grouped.
   */
  async import(uploads: readonly { name: string; bytes: Uint8Array }[]): Promise<SkillImport> {
    if (uploads.length === 0 || uploads.length > this.limits.files
      || uploads.reduce((sum, file) => sum + file.bytes.length, 0) > this.limits.uploadBytes) {
      return invalid('Invalid number or total size of skill files')
    }
    const budget = { entries: 0, bytes: 0 }
    const items = uploads.flatMap(file => bundles(unpack(file.name, file.bytes, this.limits, budget)))
    return this.commit(async () => {
      await this.checkNames(items)
      const [first] = items
      if (first === undefined) return invalid('SKILL.md is missing')
      if (items.length === 1) {
        await this.publishStandalone(first)
        return { skills: [first.skill] }
      }
      const plugin = first.skill.name
      await this.publish(this.pluginsDirectory, plugin, async (stage) => {
        for (const item of items) await writeBundle(join(stage, item.skill.name), item)
      }, this.mountPlugin)
      return { skills: items.map(({ skill }) => ({ ...skill, plugin })), plugin }
    })
  }

  /** Remove a saved skill and its resources.
   * @param name - name from the user library.
   * @returns the removed skill name.
   */
  remove(name: string): Promise<{ name: string }> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || name.length > 100) {
      return Promise.reject(new ApiRequestError(400, 'Invalid skill name', 'invalid_skill'))
    }
    return this.commit(async () => {
      const skills = await this.readLibrary()
      const skill = skills.find(entry => entry.name === name)
      if (skill === undefined) throw new ApiRequestError(404, 'Saved skill not found', 'skill_not_found')
      const plugin = skill.plugin
      const parent = plugin === undefined ? this.directory : join(this.pluginsDirectory, plugin)
      const directories = await skillDirectories(parent)
      if (!directories.includes(name) || metadata(await readFile(join(parent, name, 'SKILL.md'))).name !== name) {
        throw new ApiRequestError(404, 'Saved skill not found', 'skill_not_found')
      }
      const last = plugin !== undefined && directories.length === 1
      const target = last ? parent : join(parent, name)
      const staging = await mkdtemp(join(dirname(this.directory), '.skill-remove-'))
      try {
        await rename(target, join(staging, 'removed'))
        if (last && plugin !== undefined) await this.unmountPlugin?.(plugin)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      return { name }
    })
  }

  private commit<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.previous.then(run)
    this.previous = pending.then(() => {}, () => {})
    return pending
  }

  private async checkNames(items: readonly SkillBundle[]): Promise<void> {
    const used = new Set((await this.readLibrary()).map(skill => skill.name))
    for (const { skill } of items) {
      if (used.has(skill.name)) throw new ApiRequestError(409, 'A skill already uses this name', 'skill_exists')
      used.add(skill.name)
      await this.ensureAvailable?.(skill.name)
    }
  }

  private publishStandalone(bundle: SkillBundle): Promise<void> {
    return this.publish(this.directory, bundle.skill.name, stage => writeBundle(stage, bundle))
  }

  private async publish(
    root: string, name: string, stageFiles: (stage: string) => Promise<void>,
    activate?: (path: string, name: string) => Promise<void>,
  ): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const staging = await mkdtemp(join(dirname(this.directory), '.skill-upload-'))
    const target = join(root, name)
    try {
      await stageFiles(staging)
      try { await rename(staging, target) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new ApiRequestError(409, 'A saved skill already uses this name', 'skill_exists')
        throw error
      }
      try { await activate?.(target, name) }
      catch (error) {
        await rm(target, { recursive: true, force: true })
        throw error
      }
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
}

/** @param store - persistent library.
 * @returns authenticated Connection routes; streaming bounds uploads before buffering their contents.
 */
export function userSkillRoutes(store: UserSkillStore): ConnectionFetchRoute[] {
  return [{
    path: '/api/dv/skills', methods: ['GET'], requestBody: 'buffered',
    fetch: () => answer(() => store.list()),
  }, {
    path: '/api/dv/skills/delete', methods: ['POST'], requestBody: 'buffered',
    fetch: request => answer(() => store.remove(new URL(request.url).searchParams.get('name') ?? '')),
  }, {
    path: '/api/dv/skills/upload', methods: ['POST'], requestBody: 'streaming',
    fetch: request => answer(async () => {
      const filename = new URL(request.url).searchParams.get('filename') ?? ''
      return store.install(filename, await uploadBody(request, store.limits.uploadBytes))
    }),
  }, {
    path: '/api/dv/skills/import', methods: ['POST'], requestBody: 'streaming',
    fetch: request => answer(async () => {
      const bytes = await uploadBody(request, store.limits.uploadBytes)
      const filename = new URL(request.url).searchParams.get('filename')
      if (filename !== null) return store.import([{ name: filename, bytes }])
      let form: FormData
      try {
        form = await new Response(Buffer.from(bytes), { headers: request.headers }).formData()
      } catch {
        return invalid('Could not read the selected skill files')
      }
      const uploads = form.getAll('file')
      if (uploads.length > store.limits.files) return invalid('Skill upload contains too many files')
      return store.import(await Promise.all(uploads.map(async (file) => {
        if (typeof file === 'string') return invalid('Choose skill files to upload')
        return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }
      })))
    }),
  }]
}

async function uploadBody(request: Request, limit: number): Promise<Uint8Array> {
  const reader = request.body?.getReader()
  if (reader === undefined) return invalid('Choose a skill file to upload')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.length
      if (size > limit) {
        await reader.cancel()
        return invalid('Skill upload is too large')
      }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return bytes
}
