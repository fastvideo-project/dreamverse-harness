/**
 * The Skills page in the main column and the navigator icon that opens it. The page lists the skills a creator can start
 * with `/name`: one card per skill with its name, its description, and 使用 / Use, plus persistent user uploads, plugin
 * grouping, deletion, and highlighted upload error guidance.
 *
 * @module @dv/ui-skills/SkillsPage
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SkillEntry } from '@deepseek-ai/dsh-api-remotes/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import { DvApiError } from '@dv/ui-kit/api.ts'
import { useText } from '@dv/ui-kit/locale.ts'
import type { UserSkillEntry, UserSkillImport } from './user-skills.ts'
import css from './SkillsPage.module.css'

/** What the page and tab registrations inject. */
export interface SkillsInjected {
  /** Read the skills a creator can start with `/name`; an empty list before any chat session exists. */
  list: () => Promise<readonly SkillEntry[]>
  /** List persistent user uploads, independently of the current chat. */
  listMine?: () => Promise<readonly UserSkillEntry[]>
  /** Validate and save a Markdown file or ZIP bundle on the server. */
  upload?: (file: File) => Promise<UserSkillEntry>
  /** Import multiple files or a ZIP containing several skills. */
  importSkills?: (files: readonly File[]) => Promise<UserSkillImport>
  /** Remove one saved user skill. */
  remove?: (name: string) => Promise<unknown>
  /** Close the page and put `/name` into the chat composer. */
  use: (name: string) => void
}

type SkillCard = SkillEntry & Pick<UserSkillEntry, 'plugin'>

/** The page's read of the skill list. */
type ListState =
  | { phase: 'loading' }
  | { phase: 'ready'; skills: readonly SkillCard[] }
  | { phase: 'failed'; message: string }

/** Categorized upload failure used to show targeted recovery guidance below Choose file. */
interface UploadFailure {
  kind: 'invalid' | 'duplicate' | 'other'
  message: string
}

/** Classify a rejected upload error so the alert shows the right guidance for invalid format vs duplicate name. */
function classifyUploadError(error: unknown): UploadFailure {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof DvApiError) {
    if (error.code === 'skill_exists' || error.status === 409) return { kind: 'duplicate', message }
    if (error.code === 'invalid_skill' || error.status === 400) return { kind: 'invalid', message }
    return { kind: 'other', message }
  }
  if (/already uses this name|already exists/iu.test(message)) return { kind: 'duplicate', message }
  if (/skill|yaml|frontmatter|zip|markdown|utf-8|folder|archive|instructions|description|name/iu.test(message)) {
    return { kind: 'invalid', message }
  }
  return { kind: 'other', message }
}

/**
 * The four-point spark the navigator shows beside 技能 / Skills.
 * @returns the icon element.
 */
export function SkillsPanelIcon(): ReactNode {
  return (
    <svg
      width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
    ><path d="M12 3.5l2.1 6.4 6.4 2.1-6.4 2.1L12 20.5l-2.1-6.4L3.5 12l6.4-2.1L12 3.5Z" /></svg>
  )
}

/** @param props - opens the persistent skill library from the chat composer.
 * @returns the composer's Skills shortcut.
 */
export function SkillsLauncher({ open }: { open: () => void }): ReactNode {
  const t = useText()
  return <button type="button" className={css.launcher} onClick={open}><SkillsPanelIcon />{t('技能', 'Skills')}</button>
}

/**
 * The Skills page: a heading and an introduction, then the skill list.
 * @param props - the injected list read and use action.
 * @returns the page element.
 */
export function SkillsPage(props: InjectFace<SkillsInjected>): ReactNode {
  const t = useText()
  return (
    <section className={css.page} data-dv-skills="">
      <header className={css.head}>
        <h1 className={css.title}>{t('技能', 'Skills')}</h1>
        <p className={css.intro}>
          {t(
            '技能是写好的影视生成流程。点「使用」把 /技能名 放进对话框，补充需求后发送；智能体也会在合适的时候自己选用技能。',
            'A skill is a ready-made video-making procedure. Choose “Use” to put /name in the chat box, then add what you want and send. The agent also picks a skill on its own when one fits.',
          )}
        </p>
      </header>
      <SkillList {...props} />
    </section>
  )
}

/**
 * Highlighted upload failure banner directly below Choose file, with auto-expanded format examples for invalid uploads
 * and rename guidance for duplicate skill names.
 */
function UploadErrorAlert({ failure }: { failure: UploadFailure }): ReactNode {
  const t = useText()
  const markdownExample = t(
    '---\nname: my-video-skill\ndescription: 描述什么时候使用这个技能\n---\n在这里填写智能体应遵循的步骤。',
    '---\nname: my-video-skill\ndescription: Describe when to use this skill\n---\nWrite the instructions for the agent here.',
  )
  const zipExample = t(
    'my-video-skill.zip\n└── my-video-skill/\n    ├── SKILL.md\n    └── references/   # 可选\n        └── notes.md',
    'my-video-skill.zip\n└── my-video-skill/\n    ├── SKILL.md\n    └── references/   # optional\n        └── notes.md',
  )
  return (
    <div className={css.uploadAlert} role="alert" data-dv-skill-upload-error={failure.kind}>
      <strong className={css.uploadAlertTitle}>{t('技能上传失败', 'Skill upload failed')}</strong>
      <p className={css.uploadAlertReason}>{failure.message}</p>
      {failure.kind === 'duplicate' && (
        <p className={css.uploadAlertHint}>
          {t(
            '请修改文件顶部 YAML 头部的 name 字段为尚未使用的技能名称，然后重新上传。',
            'Change the name field in the YAML header to an unused skill name, then retry the upload.',
          )}
        </p>
      )}
      {failure.kind === 'invalid' && (
        <details className={css.uploadAlertExample} open>
          <summary>{t('有效技能格式示例', 'Valid skill format examples')}</summary>
          <p className={css.uploadAlertExampleLabel}>
            {t('Markdown 文件示例（必填 YAML 的 name 和 description，后接技能指令）：', 'Markdown example (required YAML name and description fields, followed by skill instructions):')}
          </p>
          <pre>{markdownExample}</pre>
          <p className={css.uploadAlertExampleLabel}>
            {t('ZIP 目录结构示例（包含 SKILL.md 及可选的 references/ 目录）：', 'ZIP directory layout (SKILL.md with an optional references/ folder):')}
          </p>
          <pre>{zipExample}</pre>
        </details>
      )}
    </div>
  )
}

/**
 * The skill cards, an empty note, or the failure with 重试 / Retry. The list is read each time the component mounts.
 * @param props - the list read and use action.
 * @returns the list element.
 */
function SkillList(props: SkillsInjected): ReactNode {
  const { list, listMine, upload, importSkills, remove, use } = props
  const t = useText()
  const [mine, setMine] = useState(listMine !== undefined)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploadError, setUploadError] = useState<UploadFailure>()
  const [deleteError, setDeleteError] = useState('')
  const [pendingDelete, setPendingDelete] = useState<string>()
  const [deleted, setDeleted] = useState<string>()
  const [saved, setSaved] = useState<UserSkillImport>()
  const [filename, setFilename] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  const [state, setState] = useState<ListState>({ phase: 'loading' })
  const submitUpload = importSkills !== undefined
    ? (files: File[], first: File) => (upload === undefined || files.length > 1 || first.name.toLowerCase().endsWith('.zip')
      ? importSkills(files)
      : upload(first).then(skill => ({ skills: [skill] })))
    : upload !== undefined
      ? (_files: File[], first: File) => upload(first).then(skill => ({ skills: [skill] }))
      : undefined

  const load = useCallback(() => {
    setState({ phase: 'loading' })
    const current = ++generation.current
    const read = async (): Promise<readonly SkillCard[]> => {
      if (listMine === undefined) return list()
      if (mine) return listMine()
      const [available, savedSkills] = await Promise.all([list(), listMine().catch(() => [])])
      const plugins = new Map(savedSkills.map(skill => [skill.name, skill.plugin]))
      return available.map((skill) => {
        const plugin = plugins.get(skill.name)
        return plugin === undefined ? skill : { ...skill, plugin }
      })
    }
    read().then(
      (skills) => {
        if (current === generation.current) {
          setState({ phase: 'ready', skills: [...skills].sort((a, b) => a.name.localeCompare(b.name)) })
        }
      },
      (error: unknown) => {
        if (current === generation.current) {
          setState({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
        }
      },
    )
  }, [list, listMine, mine])

  useEffect(() => { load(); return () => { generation.current += 1 } }, [load])

  const sendFiles = async (submit: (files: File[], first: File) => Promise<UserSkillImport>, files: File[]): Promise<void> => {
    const first = files[0]
    if (first === undefined) return
    setBusy(true)
    setFilename(files.map(file => file.name).join(', '))
    setUploadError(undefined)
    setDeleted(undefined)
    setSaved(undefined)
    try {
      const result = await submit(files, first)
      setSaved(result)
      setQuery('')
      load()
    } catch (error) {
      setUploadError(classifyUploadError(error))
    } finally {
      setBusy(false)
      if (fileInput.current !== null) fileInput.current.value = ''
    }
  }

  const deleteSkill = async (doRemove: NonNullable<SkillsInjected['remove']>, name: string): Promise<void> => {
    setBusy(true)
    setDeleteError('')
    setDeleted(undefined)
    setSaved(undefined)
    try {
      await doRemove(name)
      generation.current += 1
      setState(current => current.phase === 'ready'
        ? { phase: 'ready', skills: current.skills.filter(skill => skill.name !== name) }
        : current)
      setPendingDelete(undefined)
      setDeleted(name)
    } catch (error) {
      setDeleteError(error instanceof DvApiError && error.status === 404 && error.code === null
        ? t('当前 Harness 没有加载技能删除接口，请重启提供此页面的实例。', 'This Harness instance has no skill deletion endpoint. Restart the instance serving this page.')
        : error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const filtered = state.phase === 'ready' ? state.skills.filter(skill =>
    `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim())) : []
  const standalone: SkillCard[] = []
  const plugins = new Map<string, SkillCard[]>()
  for (const skill of filtered) {
    if (skill.plugin === undefined) {
      standalone.push(skill)
      continue
    }
    const members = plugins.get(skill.plugin)
    if (members === undefined) plugins.set(skill.plugin, [skill])
    else members.push(skill)
  }

  const cards = (skills: readonly SkillCard[]) => (
    <ul className={css.grid}>
      {skills.map(skill => (
        <li key={skill.name} className={css.card}>
          <span className={css.name} title={skill.name}>{skill.name}</span>
          <span className={css.description} title={skill.description}>{skill.description}</span>
          <span className={css.foot}>
            <code className={css.command} title={`/${skill.name}`}>/{skill.name}</code>
            <button
              type="button" className={css.useButton} aria-label={t(`使用 ${skill.name}`, `Use ${skill.name}`)}
              onClick={() => { use(skill.name) }}
            >{t('使用', 'Use')}</button>
            {mine && remove !== undefined && <button
              type="button" className={css.textButton} disabled={busy} aria-label={t(`删除 ${skill.name}`, `Delete ${skill.name}`)}
              onClick={() => { setDeleteError(''); setPendingDelete(skill.name) }}
            >{t('删除', 'Delete')}</button>}
          </span>
          {mine && remove !== undefined && pendingDelete === skill.name && (
            <div className={css.confirmDelete}>
              <p className={css.note}>{t(`删除技能“${skill.name}”及其资源？`, `Delete "${skill.name}" and its resources?`)}</p>
              <div className={css.confirmActions}>
                <button type="button" className={css.useButton} disabled={busy}
                  onClick={() => { void deleteSkill(remove, skill.name) }}>{t('确认删除', 'Confirm delete')}</button>
                <button type="button" className={css.textButton} disabled={busy}
                  onClick={() => { setPendingDelete(undefined); setDeleteError('') }}>{t('取消', 'Cancel')}</button>
              </div>
              {deleteError !== '' && <p className={css.deleteError} role="alert">{deleteError}</p>}
            </div>
          )}
        </li>
      ))}
    </ul>
  )

  return (
    <>
      <div className={css.toolbar}>
        {listMine !== undefined && <div className={css.tabs} aria-label={t('技能来源', 'Skill library')}>
          <button type="button" className={css.tab} aria-pressed={mine} disabled={busy}
            onClick={() => { setMine(true); setQuery('') }}>{t('我的 Skills', 'My Skills')}</button>
          <button type="button" className={css.tab} aria-pressed={!mine} disabled={busy}
            onClick={() => { setMine(false); setQuery('') }}>{t('可用技能', 'Available skills')}</button>
        </div>}
        <input type="search" className={css.search} value={query} aria-label={t('搜索技能', 'Search skills')}
          placeholder={t('搜索 Skill', 'Search skills')} onChange={(event) => { setQuery(event.target.value) }} />
      </div>
      {mine && submitUpload !== undefined && <div className={css.upload}>
        <div className={css.uploadLabel}>
          <span>{t('上传 Skill', 'Upload skill')}</span>
          <button type="button" className={css.useButton} disabled={busy}
            onClick={() => { fileInput.current?.click() }}>{t('选择文件', 'Choose file')}</button>
          <span className={css.filename} title={filename} aria-live="polite">
            {filename || t('未选择任何文件', 'No file selected')}
          </span>
          <input ref={fileInput} type="file" accept=".md,.zip" hidden disabled={busy} multiple={importSkills !== undefined}
            aria-label={t('上传 Skill 文件', 'Upload skill file')}
            onChange={(event) => { void sendFiles(submitUpload, Array.from(event.target.files ?? [])) }} />
        </div>
        {uploadError !== undefined && <UploadErrorAlert failure={uploadError} />}
        <p className={css.note}>{importSkills === undefined
          ? t('支持 Markdown 或含 SKILL.md 的 ZIP 技能包，保存后可在后续对话中使用。', 'Upload Markdown or a ZIP bundle containing SKILL.md. Saved skills stay available for later chats.')
          : t('支持 Markdown 和 ZIP。一次导入多个技能会注册为一个技能插件。', 'Upload Markdown or ZIP files. Importing several skills together registers a skill plugin.')}</p>
        <details className={css.format}>
          <summary>{t('查看技能文件格式', 'Skill file format')}</summary>
          <pre>{t('---\nname: my-video-skill\ndescription: 描述什么时候使用这个技能\n---\n在这里填写智能体应遵循的步骤。', '---\nname: my-video-skill\ndescription: Describe when to use this skill\n---\nWrite the instructions for the agent here.')}</pre>
          <p className={css.note}>{t('如需附带 references、scripts 或其他素材，请将它们与 SKILL.md 放在同一文件夹内打包。', 'Bundle references, scripts and other resources in the same folder as SKILL.md.')}</p>
        </details>
        {busy && <p className={css.note} role="status">{t('正在保存技能…', 'Saving skill…')}</p>}
        {saved !== undefined && <p className={css.note} role="status">{saved.plugin === undefined
          ? t(`已保存 /${saved.skills[0]?.name}`, `Saved /${saved.skills[0]?.name}`)
          : t(`已注册技能插件 ${saved.plugin}（${saved.skills.length} 个技能）`, `Registered skill plugin ${saved.plugin} (${saved.skills.length} skills)`)}</p>}
      </div>}
      {mine && deleted !== undefined && <p className={css.note} role="status">{t(`已删除 /${deleted}`, `Deleted /${deleted}`)}</p>}
      {state.phase === 'loading' && <p className={css.note}>{t('正在读取技能…', 'Loading skills…')}</p>}
      {state.phase === 'failed' && (
        <p className={css.note} role="alert">
          {t(`读取技能失败：${state.message}`, `Could not load skills: ${state.message}`)}
          {' '}
          <button type="button" className={css.textButton} onClick={load}>{t('重试', 'Retry')}</button>
        </p>
      )}
      {state.phase === 'ready' && state.skills.length === 0 && (
        <p className={css.note}>{mine ? t('还没有保存的技能，上传你的第一个 Skill。', 'Upload your first skill to start your library.') : t('还没有可用的技能。', 'No skills are available yet.')}</p>
      )}
      {state.phase === 'ready' && state.skills.length > 0 && filtered.length === 0 && <p className={css.note}>{t('没有匹配的技能', 'No matching skills')}</p>}
      {standalone.length > 0 && cards(standalone)}
      {[...plugins].map(([plugin, skills]) => (
        <section className={css.pluginGroup} key={plugin}>
          <h2 className={css.pluginTitle}>{t(`技能插件 · ${plugin}`, `Skill plugin · ${plugin}`)}</h2>
          {cards(skills)}
        </section>
      ))}
    </>
  )
}
