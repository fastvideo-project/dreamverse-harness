// @vitest-environment jsdom
/** The Skills page over a scripted list: cards, plugins, deletion, upload error guidance, and retry. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { SkillEntry } from '@deepseek-ai/dsh-api-remotes/client'
import { DvApiError } from '@dv/ui-kit/api.ts'
import { SkillsPage } from '../src/client/SkillsPage.tsx'

afterEach(() => { cleanup(); document.documentElement.lang = '' })

const SKILLS: SkillEntry[] = [
  { name: 'trailer', description: 'Trailer', modelInvocable: true },
  { name: 'storyboard', description: 'Storyboard', modelInvocable: true },
]

describe('SkillsPage', () => {
  it('shows one card per skill in name order, and 使用 passes the skill name', async () => {
    const use = vi.fn()
    render(<SkillsPage list={() => Promise.resolve(SKILLS)} use={use} />)
    const commands = await screen.findAllByText(/^\/[a-z-]+$/)
    expect(commands.map(node => node.textContent)).toEqual(['/storyboard', '/trailer'])
    fireEvent.click(screen.getByRole('button', { name: /trailer/ }))
    expect(use).toHaveBeenCalledWith('trailer')
  })

  it('shows the empty note when no skill is available', async () => {
    render(<SkillsPage list={() => Promise.resolve([])} use={vi.fn()} />)
    expect(await screen.findByText(/还没有可用的技能|No skills are available yet/)).toBeTruthy()
  })

  it('shows a failed read and reads again on 重试', async () => {
    const list = vi.fn()
      .mockRejectedValueOnce(new Error('session/not-found: gone'))
      .mockResolvedValueOnce(SKILLS)
    render(<SkillsPage list={list} use={vi.fn()} />)
    expect((await screen.findByRole('alert')).textContent).toContain('session/not-found: gone')
    fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }))
    expect(await screen.findByText('/storyboard')).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
  })
})

describe('My Skills', () => {
  it('uploads into the persistent library, refreshes it and supports search and use', async () => {
    const saved = { name: 'my-trailer', description: 'My trailer procedure', modelInvocable: true }
    const listMine = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([saved])
    const upload = vi.fn().mockResolvedValue(saved)
    const use = vi.fn()
    render(<SkillsPage list={() => Promise.resolve(SKILLS)} listMine={listMine} upload={upload} use={use} />)
    expect(await screen.findByText('Upload your first skill to start your library.')).toBeTruthy()
    const file = new File(['instructions'], 'SKILL.md', { type: 'text/markdown' })
    fireEvent.change(screen.getByLabelText('Upload skill file'), { target: { files: [file] } })
    expect(await screen.findByText('/my-trailer')).toBeTruthy()
    expect(upload).toHaveBeenCalledWith(file)
    expect(screen.getByRole('status').textContent).toBe('Saved /my-trailer')
    await expect((document.querySelector('[data-dv-skills]')?.outerHTML ?? '') + '\n').toMatchFileSnapshot('./expected/my-skills.html')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'absent' } })
    expect(screen.getByText('No matching skills')).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'procedure' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use my-trailer' }))
    expect(use).toHaveBeenCalledWith('my-trailer')
    fireEvent.click(screen.getByRole('button', { name: 'Available skills' }))
    expect(await screen.findByText('/storyboard')).toBeTruthy()
    expect(screen.queryByLabelText('Upload skill file')).toBeNull()
  })

  it('uploads a multi-file selection and shows the plugin on each saved skill in both tabs', async () => {
    const skills = SKILLS.map(skill => ({ ...skill, plugin: 'trailer' }))
    const listMine = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(skills)
    const importSkills = vi.fn().mockResolvedValue({ plugin: 'trailer', skills })
    const upload = vi.fn()
    render(<SkillsPage list={() => Promise.resolve(SKILLS)} listMine={listMine}
      upload={upload} importSkills={importSkills} use={vi.fn()} />)
    const files = [new File(['first'], 'trailer.md'), new File(['second'], 'storyboard.md')]
    const input = screen.getByLabelText<HTMLInputElement>('Upload skill file')
    expect(input.multiple).toBe(true)
    fireEvent.change(input, { target: { files } })
    expect(await screen.findByText('Registered skill plugin trailer (2 skills)')).toBeTruthy()
    const heading = await screen.findByRole('heading', { name: 'Skill plugin · trailer' })
    const group = heading.closest('section')!
    expect(within(group).getByText('/trailer')).toBeTruthy()
    expect(within(group).getByText('/storyboard')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Available skills' }))
    const availableGroup = (await screen.findByRole('heading', { name: 'Skill plugin · trailer' })).closest('section')!
    expect(within(availableGroup).getByText('/storyboard')).toBeTruthy()
    expect(importSkills).toHaveBeenCalledWith(files)
    expect(upload).not.toHaveBeenCalled()
  })

  it('requires confirmation and removes the card after the server confirms deletion', async () => {
    const remove = vi.fn().mockResolvedValue({ name: 'trailer' })
    const listMine = vi.fn().mockResolvedValue(SKILLS)
    render(<SkillsPage list={() => Promise.resolve(SKILLS)} listMine={listMine} remove={remove} use={vi.fn()} />)
    const button = await screen.findByRole('button', { name: 'Delete trailer' })
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    expect((await screen.findByRole('status')).textContent).toBe('Deleted /trailer')
    expect(remove).toHaveBeenCalledWith('trailer')
    expect(screen.queryByText('/trailer')).toBeNull()
    expect(screen.getByText('/storyboard')).toBeTruthy()
  })

  it('follows the page language for the file button and placeholder, and displays the chosen filename', async () => {
    render(<SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve([])}
      upload={vi.fn().mockResolvedValue({ name: 'example', description: 'Example', modelInvocable: true })} use={vi.fn()} />)
    const input = screen.getByLabelText<HTMLInputElement>('Upload skill file')
    expect(input.hidden).toBe(true)
    const click = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Choose file' }))
    expect(click).toHaveBeenCalledOnce()
    expect(screen.getByText('No file selected')).toBeTruthy()
    document.documentElement.lang = 'zh-CN'
    expect(await screen.findByRole('button', { name: '选择文件' })).toBeTruthy()
    expect(screen.getByText('未选择任何文件')).toBeTruthy()
    fireEvent.change(input, { target: { files: [new File(['instructions'], 'example.zip')] } })
    expect(await screen.findByText('example.zip')).toBeTruthy()
    document.documentElement.lang = 'en'
    expect(await screen.findByRole('button', { name: 'Choose file' })).toBeTruthy()
    expect(screen.getByText('example.zip')).toBeTruthy()
  })

  it('shows a highlighted alert with auto-expanded Markdown and ZIP examples on invalid format and clears on retry', async () => {
    const saved = { name: 'fresh-skill', description: 'Fresh skill', modelInvocable: true }
    const upload = vi.fn()
      .mockRejectedValueOnce(new DvApiError(400, 'SKILL.md needs YAML frontmatter with name and description', 'invalid_skill'))
      .mockResolvedValueOnce(saved)
    const listMine = vi.fn().mockResolvedValueOnce(SKILLS).mockResolvedValue([...SKILLS, saved])
    render(<SkillsPage list={() => Promise.resolve([])} listMine={listMine} upload={upload} use={vi.fn()} />)
    await screen.findByText('/storyboard')

    const input = screen.getByLabelText<HTMLInputElement>('Upload skill file')
    fireEvent.change(input, { target: { files: [new File(['bad'], 'broken.md')] } })

    const alert = await screen.findByRole('alert')
    expect(alert.getAttribute('data-dv-skill-upload-error')).toBe('invalid')
    expect(within(alert).getByText('Skill upload failed').tagName).toBe('STRONG')
    expect(alert.textContent).toContain('SKILL.md needs YAML frontmatter with name and description')
    const details = alert.querySelector('details')
    expect(details?.open).toBe(true)
    expect(details?.textContent).toContain('name: my-video-skill')
    expect(details?.textContent).toContain('description:')
    expect(details?.textContent).toContain('SKILL.md')
    expect(details?.textContent).toContain('references/')
    // Existing cards stay visible after failed upload.
    expect(screen.getByText('/storyboard')).toBeTruthy()
    expect(screen.getByText('/trailer')).toBeTruthy()

    // Selecting another file clears the previous error and succeeds.
    fireEvent.change(input, { target: { files: [new File(['valid'], 'fresh.md')] } })
    expect(await screen.findByText('Saved /fresh-skill')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows a highlighted duplicate-name alert with YAML rename guidance while keeping existing cards visible', async () => {
    const upload = vi.fn().mockRejectedValue(
      new DvApiError(409, 'A skill already uses this name; choose a different name', 'skill_exists'),
    )
    render(<SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve(SKILLS)} upload={upload} use={vi.fn()} />)
    await screen.findByText('/storyboard')
    const input = screen.getByLabelText<HTMLInputElement>('Upload skill file')
    fireEvent.change(input, { target: { files: [new File(['duplicate'], 'skill.md')] } })

    const alert = await screen.findByRole('alert')
    expect(alert.getAttribute('data-dv-skill-upload-error')).toBe('duplicate')
    expect(within(alert).getByText('Skill upload failed').tagName).toBe('STRONG')
    expect(alert.textContent).toContain('already uses this name')
    expect(alert.textContent).toContain('Change the name field in the YAML header to an unused skill name, then retry the upload.')
    expect(alert.querySelector('details')).toBeNull()
    expect(screen.getByText('/storyboard')).toBeTruthy()
    expect(input.disabled).toBe(false)
  })

  it.each([
    ['DvApiError 400 without code', new DvApiError(400, 'Bad payload', null), 'invalid'],
    ['DvApiError 500 server failure', new DvApiError(500, 'Server unavailable', 'internal_error'), 'other'],
    ['plain Error duplicate message', new Error('Skill already exists'), 'duplicate'],
    ['plain Error invalid YAML message', new Error('Invalid YAML header'), 'invalid'],
    ['non-Error rejection', 'network unreachable', 'other'],
  ])('classifies %s into the expected upload alert kind', async (_label, failure, expectedKind) => {
    const upload = vi.fn().mockRejectedValue(failure)
    render(<SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve([])} upload={upload} use={vi.fn()} />)
    const input = await screen.findByLabelText<HTMLInputElement>('Upload skill file')
    fireEvent.change(input, { target: { files: [new File(['body'], 'skill.md')] } })
    const alert = await screen.findByRole('alert')
    expect(alert.getAttribute('data-dv-skill-upload-error')).toBe(expectedKind)
    expect(alert.textContent).toContain(failure instanceof Error ? failure.message : failure)
  })

  it('routes single md via upload, single zip via importSkills, and supports importSkills-only mode', async () => {
    const mdSkill = { name: 'md-one', description: 'MD', modelInvocable: true }
    const zipSkill = { name: 'zip-one', description: 'ZIP', modelInvocable: true }
    const upload = vi.fn().mockResolvedValue(mdSkill)
    const importSkills = vi.fn().mockResolvedValue({ skills: [zipSkill] })
    const { rerender } = render(
      <SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve([])}
        upload={upload} importSkills={importSkills} use={vi.fn()} />,
    )
    const input = await screen.findByLabelText<HTMLInputElement>('Upload skill file')
    const mdFile = new File(['md'], 'one.md')
    fireEvent.change(input, { target: { files: [mdFile] } })
    expect(await screen.findByText('Saved /md-one')).toBeTruthy()
    expect(upload).toHaveBeenCalledWith(mdFile)
    expect(importSkills).not.toHaveBeenCalled()

    const zipFile = new File(['zip'], 'pack.zip')
    fireEvent.change(input, { target: { files: [zipFile] } })
    expect(await screen.findByText('Saved /zip-one')).toBeTruthy()
    expect(importSkills).toHaveBeenCalledWith([zipFile])

    importSkills.mockClear()
    rerender(<SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve([])}
      importSkills={importSkills} use={vi.fn()} />)
    fireEvent.change(input, { target: { files: [mdFile] } })
    expect(await screen.findByText('Saved /zip-one')).toBeTruthy()
    expect(importSkills).toHaveBeenCalledWith([mdFile])
  })

  it('ignores empty or null file selections and tolerates unmount before an in-flight upload settles', async () => {
    let resolveUpload!: (skill: { name: string; description: string; modelInvocable: boolean }) => void
    const upload = vi.fn(() => new Promise<{ name: string; description: string; modelInvocable: boolean }>((resolve) => {
      resolveUpload = resolve
    }))
    const { unmount } = render(
      <SkillsPage list={() => Promise.resolve([])} listMine={() => Promise.resolve([])} upload={upload} use={vi.fn()} />,
    )
    const input = await screen.findByLabelText<HTMLInputElement>('Upload skill file')
    fireEvent.change(input, { target: { files: [] } })
    fireEvent.change(input, { target: { files: null } })
    expect(upload).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { files: [new File(['md'], 'pending.md')] } })
    expect(upload).toHaveBeenCalledTimes(1)
    unmount()
    resolveUpload({ name: 'late', description: 'Late', modelInvocable: true })
    await Promise.resolve()
  })

  it('handles listMine failure on Available skills, switches back to My Skills, and ignores stale load errors', async () => {
    const listMine = vi.fn()
      .mockResolvedValueOnce(SKILLS)
      .mockRejectedValueOnce(new Error('mine unavailable'))
      .mockResolvedValueOnce(SKILLS)
    const { unmount } = render(<SkillsPage list={() => Promise.resolve(SKILLS)} listMine={listMine} use={vi.fn()} />)
    expect(await screen.findByText('/storyboard')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Available skills' }))
    expect(await screen.findByText('/trailer')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'My Skills' }))
    expect(await screen.findByText('/storyboard')).toBeTruthy()
    unmount()

    render(<SkillsPage list={async () => { throw 'offline' }} use={vi.fn()} />)
    expect((await screen.findByRole('alert')).textContent).toContain('offline')
    cleanup()

    let rejectPending!: (reason: unknown) => void
    const pendingList = vi.fn(() => new Promise<SkillEntry[]>((_, reject) => { rejectPending = reject }))
    const view = render(<SkillsPage list={pendingList} use={vi.fn()} />)
    view.unmount()
    rejectPending(new Error('stale error'))
    await Promise.resolve()
  })

  it('shows targeted delete error messages and preserves loading state when delete resolves during reload', async () => {
    let resolveDelete!: () => void
    const remove = vi.fn()
      .mockRejectedValueOnce(new DvApiError(404, 'HTTP 404', null))
      .mockRejectedValueOnce(new DvApiError(404, 'Saved skill not found', 'skill_not_found'))
      .mockRejectedValueOnce('delete failed')
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveDelete = resolve }))
    const listMine = vi.fn().mockResolvedValue(SKILLS)
    const { rerender } = render(
      <SkillsPage list={() => Promise.resolve(SKILLS)} listMine={listMine} remove={remove} use={vi.fn()} />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Delete trailer' }))

    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    expect((await screen.findByRole('alert')).textContent).toContain('no skill deletion endpoint')

    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Saved skill not found')

    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    expect((await screen.findByRole('alert')).textContent).toContain('delete failed')

    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    const neverListMine = vi.fn(() => new Promise<SkillEntry[]>(() => {}))
    rerender(<SkillsPage list={() => Promise.resolve(SKILLS)} listMine={neverListMine} remove={remove} use={vi.fn()} />)
    resolveDelete()
    expect((await screen.findByRole('status')).textContent).toBe('Deleted /trailer')
  })
})
