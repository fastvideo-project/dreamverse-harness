/** Uploaded skills and plugins persist on disk, mount into one consistent global skill scope, and delete cleanly. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import DvUserSkills, { USER_SKILL_ROUTES, UserSkillStore, userSkillRoutes } from '../src/index.ts'

const TEXT = '---\nname: my-trailer\ndescription: Plan my trailer\n---\nAsk for the story and make three shots.\n'
const LIMITS = { uploadBytes: 8192, extractedBytes: 16384, files: 10 }
let root: string
let store: UserSkillStore

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dv-user-skills-'))
  store = new UserSkillStore(join(root, 'skills'), LIMITS)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function upload(filename: string, bytes = strToU8(TEXT)) {
  const route = userSkillRoutes(store).find(route => route.path === USER_SKILL_ROUTES.upload)!
  return route.fetch(new Request(`http://localhost/api/dv/skills/upload?filename=${encodeURIComponent(filename)}`, {
    method: 'POST', body: Buffer.from(bytes),
  }))
}

describe('persistent user skills store', () => {
  it('uploads without a session and survives a fresh store', async () => {
    expect(await store.list()).toEqual([])
    const response = await upload('SKILL.md')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ name: 'my-trailer', description: 'Plan my trailer', modelInvocable: true })
    const reopened = new UserSkillStore(store.directory, LIMITS)
    expect((await reopened.list()).map(skill => skill.name)).toEqual(['my-trailer'])
  })

  it('keeps ZIP references and scripts with the instructions and refuses duplicate names', async () => {
    const archive = zipSync({
      'my-trailer/SKILL.md': strToU8(TEXT),
      'my-trailer/references/beats.md': strToU8('Three beats'),
      '__MACOSX/._ignored': strToU8('metadata'),
    })
    expect((await upload('my-trailer.zip', archive)).status).toBe(200)
    expect(await readFile(join(store.directory, 'my-trailer/references/beats.md'), 'utf8')).toBe('Three beats')
    const duplicate = await upload('SKILL.md')
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ code: 'skill_exists' })
    expect(await readFile(join(store.directory, 'my-trailer/SKILL.md'), 'utf8')).toBe(TEXT)
    expect(await readdir(root)).toEqual(['skills'])
  })

  it.each([
    ['bad.md', strToU8('No metadata')],
    ['bad.md', strToU8(TEXT.replace('my-trailer', '../outside'))],
    ['bad.md', strToU8(TEXT.replace('description: Plan my trailer', 'description:'))],
    ['bad.md', strToU8(TEXT.replace('---\nAsk', 'user-invocable: false\n---\nAsk'))],
    ['bad.zip', zipSync({ '../outside/SKILL.md': strToU8(TEXT) })],
    ['bad.zip', zipSync({ '/outside/SKILL.md': strToU8(TEXT) })],
    ['bad.zip', zipSync({ 'a/SKILL.md': strToU8(TEXT), 'b/SKILL.md': strToU8(TEXT) })],
    ['bad.zip', zipSync({ 'a/SKILL.md': strToU8(TEXT), 'outside.md': strToU8('outside') })],
    ['bad.zip', strToU8('Not ZIP')],
    ['bad.exe', strToU8(TEXT)],
  ])('refuses invalid bundle %s without installing files', async (name, bytes) => {
    const response = await upload(name, bytes)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'invalid_skill' })
    expect(await store.list()).toEqual([])
    expect(await readdir(root)).toEqual([])
  })

  it('imports a multi-skill ZIP, keeps resources with their skill, and rejects the whole next import on collision', async () => {
    const archive = zipSync({
      'pack/.DS_Store': strToU8('Finder metadata'),
      'pack/first/skill.md': strToU8(TEXT),
      'pack/first/references/beats.md': strToU8('Three beats'),
      'pack/second/Skill.md': strToU8(TEXT.replace('my-trailer', 'my-ending')),
    })
    const route = userSkillRoutes(store).find(route => route.path === USER_SKILL_ROUTES.import)!
    const response = await route.fetch(new Request('http://localhost/api/dv/skills/import?filename=pack.zip', {
      method: 'POST', body: Buffer.from(archive),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      plugin: 'my-trailer',
      skills: [{ name: 'my-trailer', plugin: 'my-trailer' }, { name: 'my-ending', plugin: 'my-trailer' }],
    })
    const [plugin] = await store.plugins()
    expect(await readFile(join(plugin!.path, 'my-trailer/SKILL.md'), 'utf8')).toBe(TEXT)
    expect(await readFile(join(plugin!.path, 'my-ending/SKILL.md'), 'utf8')).toContain('name: my-ending')
    expect(await readFile(join(plugin!.path, 'my-trailer/references/beats.md'), 'utf8')).toBe('Three beats')
    await expect(store.import([
      { name: 'first.md', bytes: strToU8(TEXT.replace('my-trailer', 'new-opening')) },
      { name: 'second.md', bytes: strToU8(TEXT) },
    ])).rejects.toMatchObject({ status: 409, code: 'skill_exists' })
    expect((await store.list()).map(skill => skill.name)).toEqual(['my-ending', 'my-trailer'])
  })

  it('rejects nested skill folders, files outside skill folders, and duplicate case-variant SKILL.md files', async () => {
    const outside = await upload('extra.zip', zipSync({ 'a/skill.md': strToU8(TEXT), 'README.md': strToU8('Overview') }))
    expect(outside.status).toBe(400)
    expect(await outside.text()).toContain('outside all skill folders')

    const nested = await userSkillRoutes(store).find(route => route.path === USER_SKILL_ROUTES.import)!.fetch(
      new Request('http://localhost/api/dv/skills/import?filename=nested.zip', {
        method: 'POST',
        body: Buffer.from(zipSync({
          'outer/SKILL.md': strToU8(TEXT),
          'outer/inner/SKILL.md': strToU8(TEXT.replace('my-trailer', 'my-inner')),
        })),
      }),
    )
    expect(nested.status).toBe(400)
    expect(await nested.text()).toContain('nested skill folders')

    const duplicateCase = await upload('duplicate.zip', zipSync({ 'a/SKILL.md': strToU8(TEXT), 'a/skill.md': strToU8(TEXT) }))
    expect(duplicateCase.status).toBe(400)
    expect(await duplicateCase.text()).toContain('regardless of capitalization')
    expect(await readdir(root)).toEqual([])
  })

  it('bounds the upload and declared extraction sizes before creating files', async () => {
    expect((await upload('large.md', new Uint8Array(LIMITS.uploadBytes + 1))).status).toBe(400)
    const archive = zipSync({ 'SKILL.md': strToU8(TEXT), 'huge.txt': new Uint8Array(LIMITS.extractedBytes + 1) })
    expect((await upload('large.zip', archive)).status).toBe(400)
    expect(await readdir(root)).toEqual([])
  })

  it('lists saved skills when the library also holds a folder without a valid SKILL.md', async () => {
    expect((await upload('SKILL.md')).status).toBe(200)
    await mkdir(join(store.directory, 'notes'))
    await mkdir(join(store.directory, 'draft'))
    await writeFile(join(store.directory, 'draft', 'SKILL.md'), 'No metadata')
    const route = userSkillRoutes(store).find(route => route.path === USER_SKILL_ROUTES.list)!
    const response = await route.fetch(new Request('http://localhost/api/dv/skills'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([{ name: 'my-trailer', description: 'Plan my trailer', modelInvocable: true }])
  })

  it('allows only one winner for simultaneous uploads with the same name', async () => {
    const responses = await Promise.all([upload('a.md'), upload('b.md')])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    expect((await store.list()).map(skill => skill.name)).toEqual(['my-trailer'])
    expect(await readdir(root)).toEqual(['skills'])
  })

  it('removes standalone skills and plugin members, cleaning up empty plugin folders', async () => {
    const unmounted: string[] = []
    const changed: Array<string | undefined> = []
    const tracked = new UserSkillStore(join(root, 'tracked'), LIMITS, {
      onChanged: (plugin) => { changed.push(plugin) },
      unmountPlugin: async (name) => { unmounted.push(name) },
    })
    await tracked.install('single.md', strToU8(TEXT))
    await tracked.import([
      { name: 'a.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-one')) },
      { name: 'b.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-two')) },
    ])
    await expect(tracked.remove('../escape')).rejects.toMatchObject({ status: 400, code: 'invalid_skill' })
    await expect(tracked.remove('missing-skill')).rejects.toMatchObject({ status: 404, code: 'skill_not_found' })

    expect(await tracked.remove('my-trailer')).toEqual({ name: 'my-trailer' })
    expect(await tracked.remove('pack-one')).toEqual({ name: 'pack-one' })
    expect(unmounted).toEqual([])
    expect(await tracked.plugins()).toHaveLength(1)

    expect(await tracked.remove('pack-two')).toEqual({ name: 'pack-two' })
    expect(unmounted).toEqual(['pack-one'])
    expect(await tracked.plugins()).toEqual([])
    expect(await tracked.list()).toEqual([])
    expect(changed).toEqual([undefined, undefined, 'pack-one'])
  })

  it.each([
    ['invalid UTF-8', 'bad.md', new Uint8Array([0xff, 0xfe]), 'UTF-8'],
    ['invalid YAML', 'bad.md', strToU8('---\nname: [unclosed\n---\nInstructions'), 'invalid YAML'],
    ['YAML array metadata', 'bad.md', strToU8('---\n- item\n---\nInstructions'), 'YAML object'],
    ['empty instructions', 'bad.md', strToU8('---\nname: my-trailer\ndescription: Plan\n---\n   \n'), 'cannot be empty'],
    ['non-boolean flag', 'bad.md', strToU8(TEXT.replace('---\nAsk', 'user-invocable: "yes"\n---\nAsk')), 'must be a boolean'],
    ['camelCase flag', 'bad.md', strToU8(TEXT.replace('---\nAsk', 'userInvocable: true\n---\nAsk')), 'user-invocable'],
    ['missing SKILL.md', 'empty.zip', zipSync({ 'notes.md': strToU8('hello') }), 'SKILL.md is missing'],
    ['empty path segment', 'slash.zip', zipSync({ 'a/SKILL.md': strToU8(TEXT), 'a//notes.md': strToU8('hi') }), 'invalid path'],
  ])('validates metadata and archive layout (%s)', async (_label, name, bytes, expectedMessage) => {
    await expect(store.install(name, bytes)).rejects.toMatchObject({ status: 400, code: 'invalid_skill' })
    const response = await upload(name, bytes)
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(expectedMessage)
  })

  it('enforces upload, entry-count, duplicate-path, and extracted-size budgets in unpack and import', async () => {
    await expect(store.install('large.md', new Uint8Array(LIMITS.uploadBytes + 1))).rejects.toMatchObject({ status: 400 })

    const tinyFiles = new UserSkillStore(join(root, 'tiny-files'), { uploadBytes: 8192, extractedBytes: 16384, files: 2 })
    const twoEntryZip = zipSync({ 'a/SKILL.md': strToU8(TEXT), 'a/notes.md': strToU8('hi') })
    await expect(tinyFiles.import([
      { name: 'pack.zip', bytes: twoEntryZip },
      { name: 'extra.md', bytes: strToU8(TEXT.replace('my-trailer', 'extra')) },
    ])).rejects.toMatchObject({ status: 400, code: 'invalid_skill' })

    const threeEntryZip = zipSync({ 'a/SKILL.md': strToU8(TEXT), 'a/1.txt': strToU8('1'), 'a/2.txt': strToU8('2') })
    await expect(tinyFiles.install('too-many.zip', threeEntryZip)).rejects.toMatchObject({ status: 400, code: 'invalid_skill' })

    // Patch second entry filename in a valid ZIP so both entries share the exact same path.
    const dupZip = new Uint8Array(zipSync({ 'a/SKILL.md': strToU8(TEXT), 'b/SKILL.md': strToU8(TEXT) }))
    const target = strToU8('b/SKILL.md')
    for (let i = 0; i <= dupZip.length - target.length; i += 1) {
      if (target.every((byte, offset) => dupZip[i + offset] === byte)) dupZip[i] = 'a'.charCodeAt(0)
    }
    await expect(store.install('dup.zip', dupZip)).rejects.toMatchObject({ status: 400, message: 'Skill archive contains duplicate paths' })

    const tightExtracted = new UserSkillStore(join(root, 'tight'), { uploadBytes: 4096, extractedBytes: 10, files: 10 })
    await expect(tightExtracted.install('SKILL.md', strToU8(TEXT))).rejects.toMatchObject({ status: 400 })

    await expect(store.import([])).rejects.toMatchObject({ status: 400, code: 'invalid_skill' })
    const singleImport = await store.import([{ name: 'SKILL.md', bytes: strToU8(TEXT) }])
    expect(singleImport).toEqual({ skills: [{ name: 'my-trailer', description: 'Plan my trailer', modelInvocable: true }] })
  })

  it('surfaces filesystem errors, mismatched skill directories, rename conflicts, and plugin mount rollbacks', async () => {
    const fileAsRoot = join(root, 'not-a-dir')
    await writeFile(fileAsRoot, 'file')
    await expect(new UserSkillStore(fileAsRoot, LIMITS).list()).rejects.toThrow()

    await mkdir(join(store.directory, 'broken', 'SKILL.md'), { recursive: true })
    await expect(store.list()).rejects.toThrow()
    await rm(join(store.directory, 'broken'), { recursive: true, force: true })

    // Folder name differs from SKILL.md metadata name: remove refuses with 404.
    await mkdir(join(store.directory, 'wrong-folder'), { recursive: true })
    await writeFile(join(store.directory, 'wrong-folder', 'SKILL.md'), TEXT)
    await expect(store.remove('my-trailer')).rejects.toMatchObject({ status: 404, code: 'skill_not_found' })
    await rm(join(store.directory, 'wrong-folder'), { recursive: true, force: true })

    // Existing non-empty directory without SKILL.md triggers ENOTEMPTY on rename -> 409 skill_exists.
    await mkdir(join(store.directory, 'my-trailer'), { recursive: true })
    await writeFile(join(store.directory, 'my-trailer', 'leftover.txt'), 'keep')
    await expect(store.install('SKILL.md', strToU8(TEXT))).rejects.toMatchObject({ status: 409, code: 'skill_exists' })
    await rm(join(store.directory, 'my-trailer'), { recursive: true, force: true })

    // Existing regular file at target path triggers ENOTDIR on rename -> rethrows.
    await writeFile(join(store.directory, 'my-trailer'), 'blocking-file')
    await expect(store.install('SKILL.md', strToU8(TEXT))).rejects.toThrow()
    await rm(join(store.directory, 'my-trailer'), { force: true })

    // Plugin mount failure removes staged target directory and rethrows.
    const failingMount = new UserSkillStore(join(root, 'mount-fail'), LIMITS, {
      mountPlugin: async () => { throw new Error('mount failed') },
    })
    await expect(failingMount.import([
      { name: 'a.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-a')) },
      { name: 'b.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-b')) },
    ])).rejects.toThrow('mount failed')
    expect(await failingMount.plugins()).toEqual([])
  })

  it('handles HTTP route edge cases and unexpected errors', async () => {
    const routes = userSkillRoutes(store)
    const uploadRoute = routes.find(route => route.path === USER_SKILL_ROUTES.upload)!
    const importRoute = routes.find(route => route.path === USER_SKILL_ROUTES.import)!
    const deleteRoute = routes.find(route => route.path === USER_SKILL_ROUTES.delete)!

    expect((await uploadRoute.fetch(new Request('http://localhost/api/dv/skills/upload?filename=SKILL.md', { method: 'POST' }))).status)
      .toBe(400)
    expect((await uploadRoute.fetch(new Request('http://localhost/api/dv/skills/upload', { method: 'POST', body: TEXT }))).status)
      .toBe(400)
    expect((await deleteRoute.fetch(new Request('http://localhost/api/dv/skills/delete', { method: 'POST' }))).status)
      .toBe(400)
    expect((await importRoute.fetch(new Request('http://localhost/api/dv/skills/import', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'not-multipart',
    }))).status).toBe(400)

    const tooMany = new FormData()
    for (let i = 0; i <= LIMITS.files; i += 1) tooMany.append('file', new Blob([TEXT]), `s${i}.md`)
    expect((await importRoute.fetch(new Request('http://localhost/api/dv/skills/import', { method: 'POST', body: tooMany }))).status)
      .toBe(400)

    const stringField = new FormData()
    stringField.append('file', 'not-a-file')
    expect((await importRoute.fetch(new Request('http://localhost/api/dv/skills/import', { method: 'POST', body: stringField }))).status)
      .toBe(400)

    const errStore = new UserSkillStore(join(root, 'err-store'), LIMITS, {
      ensureAvailable: async (name) => {
        if (name === 'err-obj') throw new Error('unexpected boom')
        throw 'string boom'
      },
    })
    const errUpload = userSkillRoutes(errStore).find(route => route.path === USER_SKILL_ROUTES.upload)!
    const objRes = await errUpload.fetch(new Request('http://localhost/api/dv/skills/upload?filename=a.md', {
      method: 'POST', body: TEXT.replace('my-trailer', 'err-obj'),
    }))
    expect(objRes.status).toBe(500)
    expect(await objRes.json()).toEqual({ error: 'unexpected boom', code: 'internal_error' })

    const strRes = await errUpload.fetch(new Request('http://localhost/api/dv/skills/upload?filename=b.md', {
      method: 'POST', body: TEXT.replace('my-trailer', 'err-str'),
    }))
    expect(strRes.status).toBe(500)
    expect(await strRes.json()).toEqual({ error: 'string boom', code: 'internal_error' })
  })
})

/**
 * Call one of the editor's routes: `read?name=` with GET, `create` and `update` with a JSON body.
 * @param path - the route after `/api/dv/skills/`, with its query.
 * @param body - the JSON body; absent sends a GET.
 * @returns the route's answer.
 */
async function call(path: string, body?: unknown): Promise<Response> {
  const route = userSkillRoutes(store).find(each => each.path === `/api/dv/skills/${path.split('?')[0] ?? ''}`)!
  return route.fetch(new Request(`http://localhost/api/dv/skills/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
}

describe('skills written and edited on the Skills page', () => {
  it('creates a skill from its fields, reads it back, and updates its description and instructions', async () => {
    const created = await call('create', { name: 'opening-shot', description: 'Plan an opening shot', instructions: 'Ask for the mood.\n\nThen one wide shot.' })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({ name: 'opening-shot', description: 'Plan an opening shot', modelInvocable: true })
    expect(await (await call('read?name=opening-shot')).json()).toEqual({
      name: 'opening-shot', description: 'Plan an opening shot', instructions: 'Ask for the mood.\n\nThen one wide shot.',
      path: join(store.directory, 'opening-shot', 'SKILL.md'),
    })
    const updated = await call('update', { name: 'opening-shot', description: 'Plan a calm opening: shot', instructions: 'Ask for the mood first.' })
    expect(await updated.json()).toEqual({ name: 'opening-shot', description: 'Plan a calm opening: shot', modelInvocable: true })
    expect(await (await call('read?name=opening-shot')).json()).toMatchObject({ description: 'Plan a calm opening: shot', instructions: 'Ask for the mood first.' })
    expect((await store.list()).map(skill => skill.name)).toEqual(['opening-shot'])
    expect(await readdir(join(store.directory, 'opening-shot'))).toEqual(['SKILL.md'])
  })

  it('keeps the other frontmatter keys and bundle files of an uploaded skill when it is edited', async () => {
    const archive = zipSync({
      'my-trailer/SKILL.md': strToU8(TEXT.replace('---\nAsk', 'disable-model-invocation: true\n---\nAsk')),
      'my-trailer/references/beats.md': strToU8('Three beats'),
    })
    expect((await upload('my-trailer.zip', archive)).status).toBe(200)
    expect((await call('update', { name: 'my-trailer', description: 'Plan my trailer again', instructions: 'Use the beats.' })).status).toBe(200)
    expect(await readFile(join(store.directory, 'my-trailer/references/beats.md'), 'utf8')).toBe('Three beats')
    expect(await store.list()).toEqual([{ name: 'my-trailer', description: 'Plan my trailer again', modelInvocable: false }])
  })

  it('reads and edits a skill of a plugin in its plugin folder, and refreshes that plugin', async () => {
    const onChanged = vi.fn()
    store = new UserSkillStore(join(root, 'skills'), LIMITS, { onChanged })
    await store.import([{ name: 'first.md', bytes: strToU8(TEXT) }, { name: 'second.md', bytes: strToU8(TEXT.replace('my-trailer', 'my-ending')) }])
    onChanged.mockClear()
    const path = join(store.directory, '.plugins', 'my-trailer', 'my-ending', 'SKILL.md')
    expect(await (await call('read?name=my-ending')).json()).toMatchObject({ name: 'my-ending', path })
    expect((await call('update', { name: 'my-ending', description: 'Close the trailer', instructions: 'One last shot.' })).status).toBe(200)
    expect(await readFile(path, 'utf8')).toContain('description: Close the trailer')
    expect(onChanged.mock.calls).toEqual([['my-trailer']])
    expect((await store.list()).find(skill => skill.name === 'my-ending')).toMatchObject({ plugin: 'my-trailer', description: 'Close the trailer' })
  })

  it('refuses a duplicate or invalid new skill, an invalid edit, and a read or update of a skill that is not saved', async () => {
    expect((await upload('SKILL.md')).status).toBe(200)
    expect((await call('create', { name: 'my-trailer', description: 'Again', instructions: 'Again.' })).status).toBe(409)
    expect((await call('create', { name: 'Bad Name', description: 'Bad', instructions: 'Bad.' })).status).toBe(400)
    expect((await call('create', { name: 'no-body', description: 'No body', instructions: '   ' })).status).toBe(400)
    expect((await call('update', { name: 'my-trailer', description: '', instructions: 'Still here.' })).status).toBe(400)
    expect((await call('update', { name: 'my-trailer', description: 'Long', instructions: 'x'.repeat(LIMITS.uploadBytes) })).status).toBe(400)
    expect((await call('update', { name: 'absent', description: 'Absent', instructions: 'Absent.' })).status).toBe(404)
    expect((await call('read?name=..%2Foutside')).status).toBe(404)
    expect((await call('read?name=absent')).status).toBe(404)
    const notJson = await userSkillRoutes(store).find(each => each.path === USER_SKILL_ROUTES.create)!
      .fetch(new Request('http://localhost/api/dv/skills/create', { method: 'POST', body: 'not json' }))
    expect([notJson.status, (await notJson.json() as { code: string }).code]).toEqual([400, 'invalid_skill'])
    expect((await call('update', null)).status).toBe(400)
    expect(await readFile(join(store.directory, 'my-trailer/SKILL.md'), 'utf8')).toBe(TEXT)
  })
})

describe('DvUserSkills service', () => {
  it('mounts standalone skills and multi-skill plugins in the same global skill scope across restarts and deletes', async () => {
    const libraryDir = join(root, 'service-skills')
    let ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry).await()
      await ctx.plugin(DvUserSkills, { libraryDir }).await()

      const uploadRoute = ctx.dvUserSkills.fetchRoutes().find(route => route.path === USER_SKILL_ROUTES.upload)!
      const importRoute = ctx.dvUserSkills.fetchRoutes().find(route => route.path === USER_SKILL_ROUTES.import)!
      const deleteRoute = ctx.dvUserSkills.fetchRoutes().find(route => route.path === USER_SKILL_ROUTES.delete)!

      const single = await uploadRoute.fetch(new Request('http://localhost/api/dv/skills/upload?filename=SKILL.md', {
        method: 'POST', body: TEXT,
      }))
      expect(single.status).toBe(200)

      const form = new FormData()
      form.append('file', new Blob([TEXT.replace('my-trailer', 'my-opening')]), 'opening.md')
      form.append('file', new Blob([TEXT.replace('my-trailer', 'my-ending')]), 'ending.md')
      const batch = await importRoute.fetch(new Request('http://localhost/api/dv/skills/import', {
        method: 'POST', body: form,
      }))
      expect(batch.status).toBe(200)

      // Both standalone and plugin skills live in the global `ctx.skills` scope immediately after HTTP 200.
      const standaloneSkill = await ctx.skills.get('my-trailer')
      const openingSkill = await ctx.skills.get('my-opening')
      const endingSkill = await ctx.skills.get('my-ending')
      expect(standaloneSkill?.provider).toBe('user-skills')
      expect(openingSkill?.provider).toBe('user-skills-my-opening')
      expect(endingSkill?.provider).toBe('user-skills-my-opening')

      // Restart preserves both standalone and plugin skills in the same global scope.
      await ctx.fiber.dispose()
      ctx = new Context()
      await ctx.plugin(SkillRegistry).await()
      await ctx.plugin(DvUserSkills, { libraryDir }).await()
      expect((await ctx.skills.get('my-trailer'))?.provider).toBe('user-skills')
      expect((await ctx.skills.get('my-ending'))?.provider).toBe('user-skills-my-opening')

      // Deleting removes skills immediately from `ctx.skills`.
      const remove = (name: string) => ctx.dvUserSkills.fetchRoutes()
        .find(route => route.path === USER_SKILL_ROUTES.delete)!
        .fetch(new Request(`http://localhost/api/dv/skills/delete?name=${encodeURIComponent(name)}`, { method: 'POST' }))
      expect((await remove('my-trailer')).status).toBe(200)
      expect(await ctx.skills.get('my-trailer')).toBeUndefined()
      expect((await remove('my-opening')).status).toBe(200)
      expect(await ctx.skills.get('my-opening')).toBeUndefined()
      expect((await ctx.skills.get('my-ending'))?.provider).toBe('user-skills-my-opening')
      expect((await remove('my-ending')).status).toBe(200)
      expect(await ctx.skills.get('my-ending')).toBeUndefined()
      expect(await deleteRoute.fetch(new Request('http://localhost/api/dv/skills/delete?name=my-ending', { method: 'POST' }))).toMatchObject({ status: 404 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('lists, uploads and removes a skill through the real HTTP bridge', async () => {
    const { createServer } = await import('node:http')
    const { bridge } = await import('../../../client/connection/src/http-bridge.ts')
    const routes = userSkillRoutes(store)
    const server = createServer((request, response) => {
      void bridge(request, response, {
        requestBodyMode: ({ url }) => routes.find(route => route.path === url.pathname)?.requestBody ?? 'buffered',
        fetch: async (req) => {
          const route = routes.find(candidate => candidate.path === new URL(req.url).pathname)
          if (route === undefined) return new Response('not found', { status: 404 })
          return route.fetch(req)
        },
      }).catch((error: unknown) => {
        response.writeHead(400)
        response.end(error instanceof Error ? error.message : String(error))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Missing test port')
      const base = `http://127.0.0.1:${address.port}/api/dv/skills`
      const empty = await fetch(base)
      expect(empty.status).toBe(200)
      expect(await empty.json()).toEqual([])
      const uploaded = await fetch(`${base}/upload?filename=SKILL.md`, { method: 'POST', body: TEXT })
      expect(uploaded.status).toBe(200)
      const saved = await fetch(base)
      expect(saved.status).toBe(200)
      expect(await saved.json()).toEqual([{ name: 'my-trailer', description: 'Plan my trailer', modelInvocable: true }])
      const removed = await fetch(`${base}/delete?name=my-trailer`, { method: 'POST' })
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({ name: 'my-trailer' })
      expect(await (await fetch(base)).json()).toEqual([])
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve() })
        server.closeAllConnections()
      })
    }
  })

  it('registers and disposes connection routes, checks global and preset collisions, and handles missing or disposed skills', async () => {
    const libraryDir = join(root, 'service-checks')
    // Without SkillRegistry: standalone install succeeds, multi-skill import fails cleanly.
    const bareCtx = new Context()
    try {
      await bareCtx.plugin(DvUserSkills, { libraryDir: join(root, 'bare-skills') }).await()
      expect((await bareCtx.dvUserSkills.store.install('SKILL.md', strToU8(TEXT))).name).toBe('my-trailer')
      await expect(bareCtx.dvUserSkills.store.import([
        { name: 'a.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-one')) },
        { name: 'b.md', bytes: strToU8(TEXT.replace('my-trailer', 'pack-two')) },
      ])).rejects.toThrow('Skill registry is unavailable')
    } finally {
      await bareCtx.fiber.dispose()
    }

    // With SkillRegistry, connection, and agentPresets: check global/scoped collisions, preset errors, and route disposal.
    const ctx = new Context()
    const disposedRoutes: string[] = []
    const registeredPaths: string[] = []
    try {
      ctx.provide('connection', {
        fetch: {
          register: (route: { path: string }) => {
            registeredPaths.push(route.path)
            return () => { disposedRoutes.push(route.path) }
          },
        },
      } as never)
      await ctx.plugin(SkillRegistry).await()
      ctx.skills.registerProvider(() => ({
        name: 'built-in-test',
        list: async () => [{
          name: 'global-taken', description: 'Taken globally', source: 'bundled', provider: 'built-in-test',
          rank: 100, locator: 'global-taken', invocation: { modelInvocable: true, userInvocable: true },
        }],
        get: async () => undefined,
      }))

      let presetMode: 'conflict' | 'clear' | 'throw' = 'clear'
      const presetScope = {}
      ctx.provide('agentPresets', {
        acquireScope: async () => {
          if (presetMode === 'throw') throw new Error('preset unavailable')
          return { key: presetScope, [Symbol.asyncDispose]: async () => {} }
        },
      } as never)
      const originalList = ctx.skills.list.bind(ctx.skills)
      vi.spyOn(ctx.skills, 'list').mockImplementation(async (options) => {
        if (options?.scope === presetScope) {
          return presetMode === 'conflict'
            ? [{
              name: 'preset-taken', description: 'Taken in preset', source: 'bundled', provider: 'preset',
              invocation: { modelInvocable: true, userInvocable: true },
            }]
            : []
        }
        return originalList(options)
      })

      await ctx.plugin(DvUserSkills, { libraryDir }).await()
      expect(registeredPaths).toEqual([
        USER_SKILL_ROUTES.list,
        USER_SKILL_ROUTES.read,
        USER_SKILL_ROUTES.create,
        USER_SKILL_ROUTES.update,
        USER_SKILL_ROUTES.delete,
        USER_SKILL_ROUTES.upload,
        USER_SKILL_ROUTES.import,
      ])

      await expect(ctx.dvUserSkills.store.install('a.md', strToU8(TEXT.replace('my-trailer', 'global-taken'))))
        .rejects.toMatchObject({ status: 409, code: 'skill_exists' })

      presetMode = 'conflict'
      await expect(ctx.dvUserSkills.store.install('b.md', strToU8(TEXT.replace('my-trailer', 'preset-taken'))))
        .rejects.toMatchObject({ status: 409, code: 'skill_exists' })

      presetMode = 'clear'
      expect((await ctx.dvUserSkills.store.install('c.md', strToU8(TEXT.replace('my-trailer', 'fresh-one')))).name).toBe('fresh-one')

      presetMode = 'throw'
      expect((await ctx.dvUserSkills.store.install('d.md', strToU8(TEXT.replace('my-trailer', 'fresh-two')))).name).toBe('fresh-two')
    } finally {
      await ctx.fiber.dispose()
    }
    expect(disposedRoutes).toHaveLength(7)
  })

  it('aborts plugin mounting cleanly when DvUserSkills disposes mid-mount or before import', async () => {
    const libraryDir = join(root, 'race-skills')
    const ctx = new Context()
    let releasePlugins!: (value: { name: string; path: string }[]) => void
    let pluginsStarted!: () => void
    const started = new Promise<void>((resolve) => { pluginsStarted = resolve })
    const pluginsSpy = vi.spyOn(UserSkillStore.prototype, 'plugins').mockImplementationOnce(() => {
      pluginsStarted()
      return new Promise((resolve) => { releasePlugins = resolve })
    })
    try {
      await ctx.plugin(SkillRegistry).await()
      const userSkillsFiber = ctx.plugin(DvUserSkills, { libraryDir })
      await started
      const disposedStore = ctx.dvUserSkills.store
      const disposePromise = userSkillsFiber.dispose()
      await new Promise((resolve) => { setTimeout(resolve, 20) })
      releasePlugins([])
      await disposePromise
      // SkillRegistry is still alive on ctx, while DvUserSkills disposed its mount owner.
      await expect(disposedStore.import([
        { name: 'a.md', bytes: strToU8(TEXT.replace('my-trailer', 'race-one')) },
        { name: 'b.md', bytes: strToU8(TEXT.replace('my-trailer', 'race-two')) },
      ])).rejects.toThrow('Skill registry is unavailable')
    } finally {
      pluginsSpy.mockRestore()
      await ctx.fiber.dispose()
    }
  })
})
