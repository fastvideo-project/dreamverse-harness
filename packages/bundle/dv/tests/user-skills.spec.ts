/** The real bundle `dv-user-skills` row persists standalone skills and multi-skill plugins in one global skill scope. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { expect, it, onTestFinished, vi } from 'vitest'
import { bootBundle, type Row } from './bundle.ts'

it('mounts standalone uploads and multi-skill plugins in the same global scope across restart and delete', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dv-user-library-'))
  vi.stubEnv('DSH_HOME', home)
  let bundle = await bootBundle({ skills: SkillRegistry })
  onTestFinished(async () => { await bundle.dispose(); rmSync(home, { recursive: true, force: true }) })

  // The DreamVerse preset scans only the bundled skills directory; `@dv/user-skills` owns the user library scope.
  const patch = load(
    readFileSync(fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)), 'utf8'),
    { schema: entryListSchema },
  ) as Array<{ insert?: Array<Row & { config?: { plugins?: Row[] } }> }>
  const preset = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-dreamverse')
  const presetFilesystem = preset?.config?.plugins?.find(row => row.id === 'skill-filesystem')
  const presetDirs = (presetFilesystem?.config as { customSkillDirs?: unknown[] } | undefined)?.customSkillDirs ?? []
  expect(presetDirs).toHaveLength(1)

  const route = bundle.ctx.dvUserSkills.fetchRoutes().find(candidate => candidate.path === '/api/dv/skills/upload')!
  const source = '---\nname: my-video-style\ndescription: My preferred video style\n---\nUse warm light and three short shots.\n'
  expect(await bundle.ctx.skills.get('my-video-style')).toBeUndefined()
  const collision = await route.fetch(new Request('http://localhost/api/dv/skills/upload?filename=SKILL.md', {
    method: 'POST', body: source.replace('name: my-video-style', 'name: character'),
  }))
  expect(collision.status).toBe(409)
  const response = await route.fetch(new Request('http://localhost/api/dv/skills/upload?filename=SKILL.md', {
    method: 'POST', body: source,
  }))
  expect(response.status).toBe(200)
  const first = await bundle.ctx.skills.get('my-video-style')
  expect(first?.provider).toBe('user-skills')
  expect(first?.content).toBe('Use warm light and three short shots.')
  await expect(`${first?.name}\n${first?.description}\n${first?.content}\n`).toMatchFileSnapshot('./expected/user-skill.txt')

  const importRoute = bundle.ctx.dvUserSkills.fetchRoutes().find(candidate => candidate.path === '/api/dv/skills/import')!
  const form = new FormData()
  form.append('file', new Blob([source.replace('my-video-style', 'my-opening')]), 'SKILL.md')
  form.append('file', new Blob([source.replace('my-video-style', 'my-ending')]), 'SKILL.md')
  const imported = await importRoute.fetch(new Request('http://localhost/api/dv/skills/import', { method: 'POST', body: form }))
  expect(imported.status).toBe(200)
  expect(await imported.json()).toMatchObject({
    plugin: 'my-opening',
    skills: [{ name: 'my-opening', plugin: 'my-opening' }, { name: 'my-ending', plugin: 'my-opening' }],
  })
  expect((await bundle.ctx.skills.get('my-opening'))?.provider).toBe('user-skills-my-opening')
  expect((await bundle.ctx.skills.get('my-ending'))?.content).toBe(first?.content)

  const savedRoute = bundle.ctx.dvUserSkills.fetchRoutes().find(candidate => candidate.path === '/api/dv/skills')!
  const saved = await savedRoute.fetch(new Request('http://localhost/api/dv/skills'))
  expect(await saved.json()).toMatchObject([
    { name: 'my-ending', plugin: 'my-opening' },
    { name: 'my-opening', plugin: 'my-opening' },
    { name: 'my-video-style' },
  ])

  const earlier = { dir: bundle.dir, services: bundle.services }
  await bundle.stop()
  vi.stubEnv('DSH_HOME', home)
  bundle = await bootBundle({ skills: SkillRegistry }, earlier)
  expect((await bundle.ctx.skills.get('my-video-style'))?.provider).toBe('user-skills')
  expect((await bundle.ctx.skills.get('my-video-style'))?.content).toBe(first?.content)
  expect((await bundle.ctx.skills.get('my-ending'))?.provider).toBe('user-skills-my-opening')

  const routeAfterRestart = bundle.ctx.dvUserSkills.fetchRoutes().find(candidate => candidate.path === '/api/dv/skills')!
  const deleteRoute = bundle.ctx.dvUserSkills.fetchRoutes().find(candidate => candidate.path === '/api/dv/skills/delete')!
  const remove = (name: string) => deleteRoute.fetch(new Request(
    `http://localhost/api/dv/skills/delete?${new URLSearchParams({ name })}`, { method: 'POST' },
  ))
  expect((await remove('character')).status).toBe(404)
  expect((await remove('../outside')).status).toBe(400)
  expect((await remove('my-video-style')).status).toBe(200)
  expect((await remove('my-opening')).status).toBe(200)

  const names = (await bundle.ctx.skills.list()).map(skill => skill.name)
  expect(names).not.toContain('my-opening')
  expect(names).not.toContain('my-video-style')
  expect(names).toContain('my-ending')

  expect((await remove('my-ending')).status).toBe(200)
  expect(await bundle.ctx.skills.get('my-ending')).toBeUndefined()
  const savedAfterRemoval = await routeAfterRestart.fetch(new Request('http://localhost/api/dv/skills'))
  expect(await savedAfterRemoval.json()).toEqual([])

  await bundle.stop()
  vi.stubEnv('DSH_HOME', home)
  bundle = await bootBundle({ skills: SkillRegistry }, earlier)
  expect(await bundle.ctx.skills.get('my-ending')).toBeUndefined()
  expect(await bundle.ctx.skills.get('my-video-style')).toBeUndefined()
})
