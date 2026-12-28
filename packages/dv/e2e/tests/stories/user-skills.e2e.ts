/**
 * End-to-end Chromium verification of DreamVerse user-uploaded skills (`@dv/user-skills` + `@dv/ui-skills`):
 * single upload, multi-skill plugin upload & shared heading in My Skills and Available skills, composer `/skill-name`
 * prefill, highlighted invalid-format and duplicate-name alerts (including preset-scoped built-in collisions), retry
 * clearing the error, and skill/plugin deletion.
 */
import type { Browser, BrowserContext, Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootHarness, playwright, type BootedHarness } from '../harness.ts'

function skillFile(name: string, description: string, body: string, filename = `${name}.md`) {
  return {
    name: filename,
    mimeType: 'text/markdown',
    buffer: Buffer.from(`---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`, 'utf8'),
  }
}

describe('user-uploaded skills in Chromium', () => {
  let harness: BootedHarness
  let browser: Browser
  let context: BrowserContext

  beforeAll(async () => {
    harness = await bootHarness()
    const executablePath = process.env['DSH_PLAYWRIGHT_EXECUTABLE_PATH']
    browser = await playwright.chromium.launch(executablePath === undefined ? {} : { executablePath })
    context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'en-US' })
  }, 150_000)

  afterAll(async () => {
    await context?.close().catch(() => undefined)
    await browser?.close().catch(() => undefined)
    await harness?.close()
  })

  it('uploads single skills and plugins, verifies consistent scopes and error highlights, and deletes cleanly', async () => {
    const page: Page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => { pageErrors.push(String(error)) })
    page.on('dialog', (dialog) => { void dialog.accept() })

    const { id: projectId } = await harness.api.post('/api/dv/projects', {
      title: 'Skills E2E', surface: 'canvas',
    }) as { id: string }

    await page.goto(`${harness.tokenUrl}#project=${projectId}`, { waitUntil: 'load' })
    const continueButton = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()
    if (await continueButton.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
      await continueButton.click()
    }
    const composer = page.locator('[data-dv-chat] [contenteditable="true"]:visible').first()
    await composer.waitFor({ state: 'visible', timeout: 30_000 })

    // Open Skills page from the chat composer's Skills launcher.
    await page.locator('[data-dv-chat]').getByRole('button', { name: /^(Skills|技能)$/ }).click()
    const skillsPage = page.locator('[data-dv-skills]')
    await skillsPage.waitFor({ state: 'visible', timeout: 15_000 })

    const fileInput = skillsPage.locator('input[type="file"]')

    // 1. Single skill upload.
    await fileInput.setInputFiles(skillFile('browser-solo', 'Single uploaded skill', 'Use three establishing shots.'))
    await skillsPage.getByText('Saved /browser-solo').waitFor({ state: 'visible', timeout: 15_000 })
    await skillsPage.getByText('/browser-solo', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })

    // 2. Batch/multi-skill plugin upload & shared plugin heading.
    await fileInput.setInputFiles([
      skillFile('browser-pack-one', 'First plugin member', 'Start with a wide shot.'),
      skillFile('browser-pack-two', 'Second plugin member', 'Finish with a close-up.'),
    ])
    await skillsPage.getByText('Registered skill plugin browser-pack-one (2 skills)').waitFor({ state: 'visible', timeout: 15_000 })
    const pluginHeading = skillsPage.getByRole('heading', { name: 'Skill plugin · browser-pack-one' })
    await pluginHeading.waitFor({ state: 'visible', timeout: 15_000 })
    const pluginSection = pluginHeading.locator('xpath=..')
    await pluginSection.getByText('/browser-pack-one', { exact: true }).waitFor({ state: 'visible' })
    await pluginSection.getByText('/browser-pack-two', { exact: true }).waitFor({ state: 'visible' })

    // 3. Consistent scope: switch to Available skills and confirm both standalone and plugin skills appear with shared grouping.
    await skillsPage.getByRole('button', { name: 'Available skills' }).click()
    await skillsPage.getByText('/browser-solo', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    const availablePluginHeading = skillsPage.getByRole('heading', { name: 'Skill plugin · browser-pack-one' })
    await availablePluginHeading.waitFor({ state: 'visible', timeout: 15_000 })
    const availablePluginSection = availablePluginHeading.locator('xpath=..')
    await availablePluginSection.getByText('/browser-pack-one', { exact: true }).waitFor({ state: 'visible' })
    await availablePluginSection.getByText('/browser-pack-two', { exact: true }).waitFor({ state: 'visible' })
    await skillsPage.getByText('/video-directing', { exact: true }).waitFor({ state: 'visible' })

    // Switch back to My Skills for upload error + retry + delete checks.
    await skillsPage.getByRole('button', { name: 'My Skills' }).click()
    await skillsPage.getByText('/browser-solo', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })

    // 4. Invalid-format upload -> highlighted Skill upload failed alert directly below Choose file with auto-expanded examples.
    await fileInput.setInputFiles({
      name: 'broken.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('Missing YAML frontmatter entirely.\n', 'utf8'),
    })
    const invalidAlert = skillsPage.locator('[role="alert"][data-dv-skill-upload-error="invalid"]')
    await invalidAlert.waitFor({ state: 'visible', timeout: 15_000 })
    expect(await invalidAlert.locator('strong').innerText()).toBe('Skill upload failed')
    expect(await invalidAlert.innerText()).toContain('YAML frontmatter')
    const chooseBox = await skillsPage.getByRole('button', { name: 'Choose file' }).boundingBox()
    const alertBox = await invalidAlert.boundingBox()
    expect(chooseBox).not.toBeNull()
    expect(alertBox).not.toBeNull()
    expect(alertBox!.y).toBeGreaterThanOrEqual(chooseBox!.y + chooseBox!.height)
    const details = invalidAlert.locator('details')
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true)
    const detailsText = await details.innerText()
    expect(detailsText).toContain('name: my-video-skill')
    expect(detailsText).toContain('description:')
    expect(detailsText).toContain('SKILL.md')
    expect(detailsText).toContain('references/')
    expect(await skillsPage.getByText('/browser-solo', { exact: true }).isVisible()).toBe(true)
    expect(await pluginSection.getByText('/browser-pack-one', { exact: true }).isVisible()).toBe(true)

    // 5. Duplicate-name uploads (both saved user skill and preset built-in skill) -> highlighted alert with rename guidance.
    for (const duplicateName of ['browser-solo', 'video-directing']) {
      await fileInput.setInputFiles(skillFile(duplicateName, 'Duplicate name', 'Should be rejected.'))
      const dupAlert = skillsPage.locator('[role="alert"][data-dv-skill-upload-error="duplicate"]')
      await dupAlert.waitFor({ state: 'visible', timeout: 15_000 })
      expect(await dupAlert.locator('strong').innerText()).toBe('Skill upload failed')
      expect(await dupAlert.innerText()).toContain('already uses this name')
      expect(await dupAlert.innerText()).toContain('Change the name field in the YAML header to an unused skill name, then retry the upload.')
      expect(await dupAlert.locator('details').count()).toBe(0)
      expect(await skillsPage.getByText('/browser-solo', { exact: true }).isVisible()).toBe(true)
    }

    // 6. Selecting another file clears the previous error.
    await fileInput.setInputFiles(skillFile('browser-retry', 'Retry succeeded', 'Clean retry instructions.'))
    await skillsPage.getByText('Saved /browser-retry').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await skillsPage.locator('[data-dv-skill-upload-error]').count()).toBe(0)
    await skillsPage.getByText('/browser-retry', { exact: true }).waitFor({ state: 'visible' })

    // 7. Deleting standalone skill and plugin members (and empty plugin removal).
    await skillsPage.getByRole('button', { name: 'Delete browser-solo' }).click()
    await skillsPage.getByRole('button', { name: 'Confirm delete' }).click()
    await skillsPage.getByText('Deleted /browser-solo').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await skillsPage.getByText('/browser-solo', { exact: true }).count()).toBe(0)

    await skillsPage.getByRole('button', { name: 'Delete browser-pack-one' }).click()
    await skillsPage.getByRole('button', { name: 'Confirm delete' }).click()
    await skillsPage.getByText('Deleted /browser-pack-one').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await pluginHeading.isVisible()).toBe(true)
    expect(await pluginSection.getByText('/browser-pack-two', { exact: true }).isVisible()).toBe(true)

    await skillsPage.getByRole('button', { name: 'Delete browser-pack-two' }).click()
    await skillsPage.getByRole('button', { name: 'Confirm delete' }).click()
    await skillsPage.getByText('Deleted /browser-pack-two').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await pluginHeading.count()).toBe(0)
    expect(await skillsPage.getByText('/browser-retry', { exact: true }).isVisible()).toBe(true)

    // 8. Verify deletion propagated immediately to Available skills and Use prefills composer `/browser-retry`.
    await skillsPage.getByRole('button', { name: 'Available skills' }).click()
    await skillsPage.getByText('/browser-retry', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    expect(await skillsPage.getByText('/browser-solo', { exact: true }).count()).toBe(0)
    expect(await skillsPage.getByText('/browser-pack-one', { exact: true }).count()).toBe(0)
    expect(await skillsPage.getByText('/browser-pack-two', { exact: true }).count()).toBe(0)

    await skillsPage.getByRole('button', { name: 'Use browser-retry' }).click()
    await skillsPage.waitFor({ state: 'hidden', timeout: 15_000 })
    expect((await composer.innerText()).trim()).toBe('/browser-retry')

    expect(pageErrors).toEqual([])
  }, 150_000)
})
