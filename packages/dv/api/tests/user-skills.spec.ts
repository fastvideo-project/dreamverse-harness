/** Uploaded bundles persist intact and become discoverable by the existing filesystem provider. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as Filesystem from '@deepseek-ai/dsh-skill-filesystem'
import { UserSkillStore, userSkillRoutes } from '../src/user-skills.ts'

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
  const route = userSkillRoutes(store).find(route => route.path === '/api/dv/skills/upload')!
  return route.fetch(new Request(`http://localhost/api/dv/skills/upload?filename=${encodeURIComponent(filename)}`, {
    method: 'POST', body: Buffer.from(bytes),
  }))
}

describe('persistent user skills', () => {
  it('uploads without a session and survives a fresh store and filesystem provider', async () => {
    expect(await store.list()).toEqual([])
    const response = await upload('SKILL.md')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ name: 'my-trailer', description: 'Plan my trailer', modelInvocable: true })
    const reopened = new UserSkillStore(store.directory, LIMITS)
    expect((await reopened.list()).map(skill => skill.name)).toEqual(['my-trailer'])
    const ctx = new Context()
    try {
      await ctx.plugin(SkillRegistry)
      await ctx.plugin(Filesystem, { includeDefaultRoots: false, customSkillDirs: [store.directory], watch: false })
      const skill = await ctx.skills.get('my-trailer')
      expect(skill?.content).toBe('Ask for the story and make three shots.')
      expect(skill?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps ZIP references and scripts with the instructions and refuses duplicate names', async () => {
    const archive = zipSync({ 'my-trailer/SKILL.md': strToU8(TEXT), 'my-trailer/references/beats.md': strToU8('Three beats'), '__MACOSX/._ignored': strToU8('metadata') })
    expect((await upload('my-trailer.zip', archive)).status).toBe(200)
    expect(await readFile(join(store.directory, 'my-trailer/references/beats.md'), 'utf8')).toBe('Three beats')
    expect((await upload('SKILL.md')).status).toBe(409)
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
    const route = userSkillRoutes(store).find(route => route.path === '/api/dv/skills/import')!
    const response = await route.fetch(new Request('http://localhost/api/dv/skills/import?filename=pack.zip', {
      method: 'POST', body: Buffer.from(archive),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ plugin: 'my-trailer', skills: [{ name: 'my-trailer' }, { name: 'my-ending' }] })
    const [plugin] = await store.plugins()
    expect(await readFile(join(plugin!.path, 'my-trailer/SKILL.md'), 'utf8')).toBe(TEXT)
    expect(await readFile(join(plugin!.path, 'my-ending/SKILL.md'), 'utf8')).toContain('name: my-ending')
    expect(await readFile(join(plugin!.path, 'my-trailer/references/beats.md'), 'utf8')).toBe('Three beats')
    await expect(store.import([
      { name: 'first.md', bytes: strToU8(TEXT.replace('my-trailer', 'new-opening')) },
      { name: 'second.md', bytes: strToU8(TEXT) },
    ])).rejects.toMatchObject({ status: 409 })
    expect((await store.list()).map(skill => skill.name)).toEqual(['my-ending', 'my-trailer'])
  })

  it('identifies a file outside the skill folders', async () => {
    const archive = zipSync({ 'a/skill.md': strToU8(TEXT), 'README.md': strToU8('Archive overview') })
    const response = await upload('extra.zip', archive)
    expect(response.status).toBe(400)
    const message = await response.text()
    expect(message).toContain('outside all skill folders')
    expect(message).toContain('README.md')
    expect(await readdir(root)).toEqual([])
  })

  it('rejects two differently capitalized instructions in the same folder', async () => {
    const archive = zipSync({ 'a/SKILL.md': strToU8(TEXT), 'a/skill.md': strToU8(TEXT) })
    const response = await upload('duplicate.zip', archive)
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('regardless of capitalization')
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
    const route = userSkillRoutes(store).find(route => route.path === '/api/dv/skills')!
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
})

it('lists, uploads and removes a skill through the real HTTP bridge', async () => {
  const { createServer } = await import('node:http')
  const { bridge } = await import('../../../client/connection/src/http-bridge.ts')
  const routes = userSkillRoutes(store)
  const server = createServer((request, response) => {
    void bridge(request, response, {
      requestBodyMode: ({ url }) => routes.find(route => route.path === url.pathname)?.requestBody ?? 'buffered',
      fetch: async (request) => {
        const route = routes.find(route => route.path === new URL(request.url).pathname)
        if (route === undefined) return new Response('not found', { status: 404 })
        return route.fetch(request)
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
