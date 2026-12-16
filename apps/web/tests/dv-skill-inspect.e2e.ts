/** Replay the recorded skill-load Session in DreamVerse and open its tool call from Chat. */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { bootHarness } from '../../../packages/dv/e2e/tests/harness.ts'
import { fixtureUserPrompts, seedSession, selectedSessionFixture, webSnapshotMode, watchConsole } from './scaffold.ts'
import { expandOwningTurnProcess, newEnglishPage } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/session/skill-load/session.v4.jsonl', import.meta.url))
const BROWSE_PICKER = fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url))
const PROJECT_NAME = 'Inspect recorded skill'
const SESSION_ID = 'dreamverse-skill-inspect-web-e2e'
const CALL_ID = 'call_skill_load'
const SKILL_NAME = 'editing-cordis-compositions'

it.skipIf(webSnapshotMode() === 'record')('opens the recorded Skill call in Trajectory and keeps DreamVerse Chat', async () => {
  const fixture = await readFile(await selectedSessionFixture(FIXTURE), 'utf8')
  const [prompt] = fixtureUserPrompts(fixture)
  if (prompt === undefined) throw new Error('The recorded skill session has no user prompt.')
  const harness = await bootHarness({
    patch: BROWSE_PICKER,
    async prepareHome({ harnessHome, projectsFolder }) {
      const workspaceCwd = join(projectsFolder, PROJECT_NAME)
      await mkdir(workspaceCwd, { recursive: true })
      await seedSession({ harnessHome, persistenceRoot: join(harnessHome, 'sessions'), workspaceCwd }, fixture, SESSION_ID)
    },
  })
  try {
    const project = await harness.api.post('/api/dv/projects', {
      folder: join(harness.projectsFolder, PROJECT_NAME), session: SESSION_ID, surface: 'chat',
    }) as { id: string }
    const browser = await chromium.launch()
    try {
      const page = await newEnglishPage(browser)
      const tripwire = watchConsole(page)
      const location = new URLSearchParams({ project: project.id, session: SESSION_ID })
      await page.goto(`${harness.tokenUrl}#${location}`, { waitUntil: 'load' })

      const session = page.locator(`[data-sidebar-right-session="${SESSION_ID}"]`)
      const chat = session.locator('[data-dv-chat]')
      const trajectory = session.locator('[data-dv-trajectory]')
      const call = chat.locator(`[data-chat-call-id="${CALL_ID}"] [data-tool="skill"]`)
      await chat.getByText(prompt, { exact: true }).waitFor()
      await expandOwningTurnProcess(page, call)
      await call.getByRole('button', { name: `Skill ${SKILL_NAME}`, exact: true }).click()
      expect(await trajectory.isVisible()).toBe(false)
      await call.getByRole('button', { name: 'Inspect', exact: true }).click()

      await trajectory.waitFor({ timeout: 10_000 })
      const selected = trajectory.locator('tr[data-selected="true"]')
      await expect.poll(() => selected.getAttribute('data-trajectory-row-key')).toBe(`tool%00call%00${CALL_ID}`)
      expect(await selected.innerText()).toContain(SKILL_NAME)
      expect(await chat.count()).toBe(1)
      expect(new URLSearchParams(new URL(page.url()).hash.slice(1))).toEqual(location)
      await session.getByRole('tab').filter({
        has: page.locator('[data-dockkit-tab-title]', { hasText: /^Chat$/u }),
      }).click()
      await chat.getByText(prompt, { exact: true }).waitFor()
      expect(await trajectory.isVisible()).toBe(false)
      expect(tripwire.pageErrors).toEqual([])
      expect(harness.model.requests).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await harness.close()
  }
})
