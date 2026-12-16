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
})
