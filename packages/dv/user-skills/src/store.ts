/**
 * Disk-backed store and authenticated HTTP routes for user-uploaded skills. Validates Markdown and ZIP bundles before
 * atomic directory publication, groups multi-skill imports as plugins under `.plugins/`, reads and edits one saved
 * skill's SKILL.md for the Skills page's editor, and removes saved skills and empty plugin groups safely.
 *
 * @module @dv/user-skills/store
 */
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { unzipSync } from 'fflate'
import { parse, stringify } from 'yaml'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'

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

/** The fields of a skill written or edited on the Skills page. */
export interface SkillText {
  name: string
  description: string
  instructions: string
}

/** A saved skill as the editor reads it: its fields and the path of its SKILL.md on the harness machine. */
export interface SavedSkillText extends SkillText {
  path: string
}

/** Result of importing a skill selection. */
export interface SkillImport {
  skills: SavedSkill[]
  plugin?: string
}

/** Host integration callbacks used by {@link UserSkillStore} around disk commits. */
export interface UserSkillHooks {
  /** Check whether a skill name is already registered outside the library. */
  ensureAvailable?: (name: string) => Promise<void>
  /** Notify the host when the standalone library (`plugin === undefined`) or a plugin directory changes. */
  onChanged?: (plugin?: string) => void
  /** Mount a newly committed plugin before the import succeeds. */
  mountPlugin?: (path: string, name: string) => Promise<void>
  /** Unmount a plugin after its last member is removed. */
  unmountPlugin?: (name: string) => Promise<void>
}

/** Structured request error turned into a JSON error response by {@link userSkillRoutes}. */
export class UserSkillError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string, readonly code: string) {
    super(message)
    this.name = 'UserSkillError'
  }
}

interface SkillBundle {
  skill: SavedSkill
  prefix: string
  files: [string, Uint8Array][]
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const EXISTS_CODES = new Set<string | undefined>(['EEXIST', 'ENOTEMPTY'])

/** @throws UserSkillError `400 invalid_skill` with the given message. */
function invalid(message: string): never {
  throw new UserSkillError(400, message, 'invalid_skill')
}

/** The YAML frontmatter fields and the instruction body of SKILL.md. */
function split(bytes: Uint8Array): { fields: Record<string, unknown>; body: string } {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return invalid('SKILL.md must be UTF-8 text') }
  const [, frontmatter, body] = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(text) ?? []
  if (frontmatter === undefined || body === undefined) {
    return invalid('SKILL.md needs YAML frontmatter with name and description')
  }
  let data: unknown
  try { data = parse(frontmatter) }
  catch { return invalid('SKILL.md has invalid YAML frontmatter') }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return invalid('Skill metadata must be a YAML object')
  return { fields: data as Record<string, unknown>, body }
}

/** SKILL.md text from frontmatter fields and an instruction body. */
function compose(fields: Record<string, unknown>, instructions: string): Uint8Array {
  return new TextEncoder().encode(`---\n${stringify(fields)}---\n${instructions.trim()}\n`)
}

/** Validate SKILL.md: UTF-8, YAML frontmatter, name, description, invocation flags, and nonempty instructions. */
function metadata(bytes: Uint8Array): SavedSkill {
  const { fields, body } = split(bytes)
  if (typeof fields['name'] !== 'string' || !SKILL_NAME.test(fields['name']) || fields['name'].length > 100) {
    return invalid('Skill name must use lowercase letters, numbers and hyphens (up to 100 characters)')
  }
  if (typeof fields['description'] !== 'string' || fields['description'].trim() === '') return invalid('Skill description is required')
  if (body.trim() === '') return invalid('Skill instructions cannot be empty')
  for (const key of ['user-invocable', 'disable-model-invocation']) {
    if (fields[key] !== undefined && typeof fields[key] !== 'boolean') return invalid(`${key} must be a boolean`)
  }
  if (fields['userInvocable'] !== undefined || fields['disableModelInvocation'] !== undefined) {
    return invalid('Use user-invocable and disable-model-invocation in frontmatter')
  }
  if (fields['user-invocable'] === false) return invalid('Uploaded skills must allow user invocation')
  return { name: fields['name'], description: fields['description'].trim(), modelInvocable: fields['disable-model-invocation'] !== true }
}

/** Unpack one Markdown file or ZIP archive while enforcing entry count, path safety, and byte budgets. */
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
      if (error instanceof UserSkillError) throw error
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

/** Partition unpacked files into non-nested skill bundles, normalizing any case of `SKILL.md`. */
function bundles(files: Record<string, Uint8Array>): [SkillBundle, ...SkillBundle[]] {
  const instructions = Object.entries(files).filter(([path]) => isInstruction(path)).sort(([a], [b]) => a.localeCompare(b))
  const [firstInstruction, ...restInstructions] = instructions
  if (firstInstruction === undefined) return invalid('SKILL.md is missing')
  const prefixes = new Set<string>()
  const makeBundle = ([path, content]: [string, Uint8Array]): SkillBundle => {
    const prefix = path.slice(0, path.lastIndexOf('/') + 1)
    if (prefixes.has(prefix)) return invalid('Each skill folder must contain exactly one SKILL.md, regardless of capitalization')
    prefixes.add(prefix)
    return { skill: metadata(content), prefix, files: [] }
  }
  const items: [SkillBundle, ...SkillBundle[]] = [makeBundle(firstInstruction), ...restInstructions.map(makeBundle)]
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

/** Read valid saved skill summaries from a root directory, skipping folders without a valid `SKILL.md`. */
async function readSkills(directory: string, plugin?: string): Promise<SavedSkill[]> {
  const skills = await Promise.all((await skillDirectories(directory)).map(async (name) => {
    try {
      const skill = metadata(await readFile(join(directory, name, 'SKILL.md')))
      return plugin === undefined ? skill : { ...skill, plugin }
    } catch (error) {
      if (error instanceof UserSkillError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }))
  return skills.filter(skill => skill !== undefined)
}

/** Disk-backed user library; restarting the application preserves every installed skill and plugin. */
export class UserSkillStore {
  /** @param directory - root directory storing standalone skills and `.plugins/<plugin>/`.
   * @param limits - upload and extraction bounds.
   * @param hooks - optional registry collision, invalidation, and plugin lifecycle callbacks.
   */
  constructor(
    readonly directory: string,
    readonly limits: UserSkillLimits,
    private readonly hooks: UserSkillHooks = {},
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

  /** Install one Markdown file or single-skill ZIP bundle without replacing an existing skill.
   * @param filename - original upload name, used only to select its format.
   * @param bytes - uploaded contents.
   * @returns saved metadata after all files are committed.
   * @throws UserSkillError for malformed, oversized or duplicate bundles.
   */
  async install(filename: string, bytes: Uint8Array): Promise<SavedSkill> {
    const files = unpack(filename, bytes, this.limits, { entries: 0, bytes: 0 })
    const items = bundles(files)
    if (items.length !== 1) {
      return invalid('Upload one skill bundle containing exactly one SKILL.md')
    }
    const [bundle] = items
    return this.commit(async () => {
      await this.checkNames([bundle])
      await this.publishStandalone(bundle)
      return bundle.skill
    })
  }

  /** Import a selection as a standalone skill or as one plugin when it contains multiple skills.
   * @param uploads - Markdown and ZIP files within the request size limit.
   * @returns saved skills and their plugin name when grouped.
   */
  async import(uploads: readonly { name: string; bytes: Uint8Array }[]): Promise<SkillImport> {
    const [firstUpload, ...restUploads] = uploads
    if (firstUpload === undefined || uploads.length > this.limits.files
      || uploads.reduce((sum, file) => sum + file.bytes.length, 0) > this.limits.uploadBytes) {
      return invalid('Invalid number or total size of skill files')
    }
    const budget = { entries: 0, bytes: 0 }
    const [first, ...firstRest] = bundles(unpack(firstUpload.name, firstUpload.bytes, this.limits, budget))
    const items: [SkillBundle, ...SkillBundle[]] = [
      first,
      ...firstRest,
      ...restUploads.flatMap(file => bundles(unpack(file.name, file.bytes, this.limits, budget))),
    ]
    return this.commit(async () => {
      await this.checkNames(items)
      if (items.length === 1) {
        await this.publishStandalone(first)
        return { skills: [first.skill] }
      }
      const plugin = first.skill.name
      await this.publish(this.pluginsDirectory, plugin, async (stage) => {
        for (const item of items) await writeBundle(join(stage, item.skill.name), item)
      }, this.hooks.mountPlugin)
      return { skills: items.map(({ skill }) => ({ ...skill, plugin })), plugin }
    })
  }

  /** Save a new skill written on the Skills page as its SKILL.md, through the same checks as an upload.
   * @param text - the name, description and instructions.
   * @returns saved metadata.
   * @throws UserSkillError for invalid fields or a name that is already used.
   */
  create(text: SkillText): Promise<SavedSkill> {
    return this.install('SKILL.md', compose({ name: text.name, description: text.description }, text.instructions))
  }

  /** Read the editable fields of one saved skill, standalone or a member of a plugin.
   * @param name - the skill name.
   * @returns its name, description, instructions, and the path of its SKILL.md.
   * @throws UserSkillError `404 skill_not_found` when the library has no such skill.
   */
  read(name: string): Promise<SavedSkillText> {
    return this.commit(async () => {
      const { path } = await this.skillFile(name)
      const { fields, body } = split(await readFile(path))
      const description = typeof fields['description'] === 'string' ? fields['description'].trim() : ''
      return { name, description, instructions: body.trim(), path }
    })
  }

  /** Replace the description and instructions of one saved skill. The name stays, because it is the folder name and the
   * `/name` command; the other frontmatter keys and the bundle's other files are kept, and SKILL.md is replaced in one
   * rename.
   * @param text - the skill name, and its new description and instructions.
   * @returns saved metadata.
   * @throws UserSkillError `404 skill_not_found` for an unknown skill, `400 invalid_skill` for invalid fields.
   */
  update(text: SkillText): Promise<SavedSkill> {
    return this.commit(async () => {
      const { path, plugin } = await this.skillFile(text.name)
      const { fields } = split(await readFile(path))
      const bytes = compose({ ...fields, name: text.name, description: text.description }, text.instructions)
      if (bytes.length > this.limits.uploadBytes) return invalid('Skill instructions are too large')
      const skill = metadata(bytes)
      const temporary = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`
      try {
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
        await rename(temporary, path)
      } finally { await rm(temporary, { force: true }) }
      this.hooks.onChanged?.(plugin)
      return skill
    })
  }

  /** Remove a saved skill and its resources; removes and unmounts its plugin when its last member is deleted.
   * @param name - name from the user library.
   * @returns the removed skill name.
   */
  remove(name: string): Promise<{ name: string }> {
    if (!SKILL_NAME.test(name) || name.length > 100) {
      return Promise.reject(new UserSkillError(400, 'Invalid skill name', 'invalid_skill'))
    }
    return this.commit(async () => {
      const skills = await this.readLibrary()
      const skill = skills.find(entry => entry.name === name)
      if (skill === undefined) throw new UserSkillError(404, 'Saved skill not found', 'skill_not_found')
      const plugin = skill.plugin
      const parent = plugin === undefined ? this.directory : join(this.pluginsDirectory, plugin)
      const directories = await skillDirectories(parent)
      if (!directories.includes(name) || metadata(await readFile(join(parent, name, 'SKILL.md'))).name !== name) {
        throw new UserSkillError(404, 'Saved skill not found', 'skill_not_found')
      }
      const last = plugin !== undefined && directories.length === 1
      const target = last ? parent : join(parent, name)
      const staging = await mkdtemp(join(dirname(this.directory), '.skill-remove-'))
      try {
        await rename(target, join(staging, 'removed'))
        if (plugin !== undefined && directories.length === 1) await this.hooks.unmountPlugin?.(plugin)
        else this.hooks.onChanged?.(plugin)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      return { name }
    })
  }

  /**
   * The SKILL.md path of one saved skill and the plugin it belongs to; refuses names that are not skill names, so no
   * path leaves the library.
   */
  private async skillFile(name: string): Promise<{ path: string; plugin: string | undefined }> {
    const missing = new UserSkillError(404, 'Saved skill not found', 'skill_not_found')
    if (!SKILL_NAME.test(name) || name.length > 100) throw missing
    const skill = (await this.readLibrary()).find(entry => entry.name === name)
    if (skill === undefined) throw missing
    const parent = skill.plugin === undefined ? this.directory : join(this.pluginsDirectory, skill.plugin)
    return { path: join(parent, name, 'SKILL.md'), plugin: skill.plugin }
  }

  private commit<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.previous.then(run)
    this.previous = pending.then(() => {}, () => {})
    return pending
  }

  private async checkNames(items: readonly SkillBundle[]): Promise<void> {
    const used = new Set((await this.readLibrary()).map(skill => skill.name))
    for (const { skill } of items) {
      if (used.has(skill.name)) {
        throw new UserSkillError(409, 'A skill already uses this name; choose a different name', 'skill_exists')
      }
      used.add(skill.name)
      await this.hooks.ensureAvailable?.(skill.name)
    }
  }

  private async publishStandalone(bundle: SkillBundle): Promise<void> {
    await this.publish(this.directory, bundle.skill.name, stage => writeBundle(stage, bundle))
    this.hooks.onChanged?.()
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
        if (EXISTS_CODES.has((error as NodeJS.ErrnoException).code)) {
          throw new UserSkillError(409, 'A saved skill already uses this name; choose a different name', 'skill_exists')
        }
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

/** Authenticated HTTP route paths served by `@dv/user-skills`. */
export const USER_SKILL_ROUTES = {
  list: '/api/dv/skills',
  read: '/api/dv/skills/read',
  create: '/api/dv/skills/create',
  update: '/api/dv/skills/update',
  upload: '/api/dv/skills/upload',
  import: '/api/dv/skills/import',
  delete: '/api/dv/skills/delete',
} as const

/** Run a route body and answer with JSON or `{ error, code }`. */
async function answer(run: () => unknown): Promise<Response> {
  try {
    return Response.json(await run(), { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error instanceof UserSkillError) {
      return Response.json({ error: error.message, code: error.code }, {
        status: error.status, headers: { 'cache-control': 'no-store' },
      })
    }
    const message = error instanceof Error ? error.message : String(error)
    return Response.json({ error: message, code: 'internal_error' }, {
      status: 500, headers: { 'cache-control': 'no-store' },
    })
  }
}

/** Read a streaming request body while rejecting payloads that exceed `limit`. */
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

/** The `{name, description, instructions}` JSON body of a create or update request; missing fields are empty. */
async function skillText(request: Request): Promise<SkillText> {
  let body: unknown
  try { body = await request.json() }
  catch { return invalid('Send the skill name, description and instructions') }
  if (typeof body !== 'object' || body === null) return invalid('Send the skill name, description and instructions')
  const fields = body as Record<string, unknown>
  const text = (key: string): string => (typeof fields[key] === 'string' ? fields[key] : '')
  return { name: text('name'), description: text('description'), instructions: text('instructions') }
}

/** @param store - persistent library.
 * @returns authenticated Connection routes; streaming bounds uploads before buffering their contents.
 */
export function userSkillRoutes(store: UserSkillStore): ConnectionFetchRoute[] {
  return [{
    path: USER_SKILL_ROUTES.list, methods: ['GET'], requestBody: 'buffered',
    fetch: () => answer(() => store.list()),
  }, {
    path: USER_SKILL_ROUTES.read, methods: ['GET'], requestBody: 'buffered',
    fetch: request => answer(() => store.read(new URL(request.url).searchParams.get('name') ?? '')),
  }, {
    path: USER_SKILL_ROUTES.create, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answer(async () => store.create(await skillText(request))),
  }, {
    path: USER_SKILL_ROUTES.update, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answer(async () => store.update(await skillText(request))),
  }, {
    path: USER_SKILL_ROUTES.delete, methods: ['POST'], requestBody: 'buffered',
    fetch: request => answer(() => store.remove(new URL(request.url).searchParams.get('name') ?? '')),
  }, {
    path: USER_SKILL_ROUTES.upload, methods: ['POST'], requestBody: 'streaming',
    fetch: request => answer(async () => {
      const filename = new URL(request.url).searchParams.get('filename') ?? ''
      return store.install(filename, await uploadBody(request, store.limits.uploadBytes))
    }),
  }, {
    path: USER_SKILL_ROUTES.import, methods: ['POST'], requestBody: 'streaming',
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
