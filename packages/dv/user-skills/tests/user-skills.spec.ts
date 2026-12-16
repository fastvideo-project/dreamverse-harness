/** Uploaded skills and plugins persist on disk, mount into one consistent global skill scope, and delete cleanly. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
})
