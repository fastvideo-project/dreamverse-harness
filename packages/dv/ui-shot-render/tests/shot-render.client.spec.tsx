// @vitest-environment jsdom
/**
 * What the shot render declaration adds to the generation kit, through the real `@dv/ui-shot-render` plugin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import type { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { HistoryRow } from '@dv/ui-history/contract'
import { createRegistry } from '@dv/ui-kit/registries.ts'
import type { WireOperation } from '@dv/ui-kit/types.ts'
import type { EditorHost, NodeView } from '../../ui-canvas/src/client/contract/index.ts'
import { createDvCanvas } from '../../ui-canvas/src/client/dv-canvas.ts'
import { buildCanvasGraph } from '../../ui-canvas/src/client/graph.ts'
import { apply as assetPoolApply, inject as assetPoolInject } from '../../ui-asset-pool/src/client/index.ts'
import { composerStack } from '../../ui-composer/tests/composer-stack.client.ts'
import { fixtureState, MODELS, OPERATIONS, record, scriptedFetch } from '../../ui-kit/tests/fixture.client.tsx'
import type { ProjectRecord, WireOperation } from '@dv/ui-kit/types.ts'
import { apply as mediaApply, inject as mediaInject } from '../../ui-media/src/client/index.ts'
import { apply, inject } from '../src/client/index.ts'
import { apply as hostApply } from '../src/index.ts'
import { shotRenderBar } from '../src/client/param-bar.ts'

let runtime: SlotTestRuntime | undefined
let reference: Disposable | undefined

afterEach(async () => {
  reference?.[Symbol.dispose]()
  reference = undefined
  await runtime?.dispose()
  runtime = undefined
  cleanup()
  vi.unstubAllGlobals()
  document.documentElement.lang = ''
})

/** The slots that the canvas Factory and DSH's tool tree declare for the plugin's entries. */
const CHILDREN = {
  'dv.canvas.card': { kind: 'keyed', scope: 'root' },
  'dv.canvas.editor': { kind: 'keyed', scope: 'root' },
  'tool.call.toolview': { kind: 'keyed', scope: 'session', inject: { hooks: { toolCallArgumentsPartial: () => () => '' } } },
} as const

/**
 * Mount the shot render plugin with the canvas registries, the History registry, and the real media, asset pool and
 * composer plugins, over the scripted `/api/dv` routes.
 */
async function mountShotRender() {
  vi.stubGlobal('fetch', scriptedFetch().fetch)
  runtime = await SlotTestRuntime.create()
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  const canvas = createDvCanvas()
  const rows = createRegistry<HistoryRow>(row => [row.match], row => row.match)
  runtime.ctx.provide('dvCanvas', canvas)
  runtime.ctx.provide('dvHistory', { rows })
  runtime.ctx.provide('sidebarRightTabs', { register: () => () => {} } as never)
  await runtime.declare(CHILDREN)
  await runtime.mount({ inject: [...mediaInject], apply: mediaApply })
  await runtime.mount({ inject: [...assetPoolInject], apply: assetPoolApply })
  await runtime.mount(composerStack)
  const plugin = await runtime.mount({ inject, apply })
  return { runtime, plugin, canvas, rows }
}

/** The fixture's shot nodes, each at its first version, as the shot editor and card receive them. */
function shotsOf(canvas: ReturnType<typeof createDvCanvas>, state = fixtureState()): Map<string, NodeView> {
  const graph = buildCanvasGraph(state, OPERATIONS, 'zh', {
    nodeTypes: canvas.nodeTypes.getSnapshot(), recordsInUse: [], versionKinds: [],
  })
  return new Map(graph.nodes.flatMap(node => node.type === 'shot'
    ? [[node.id, { ...graph.atVersion(node, node.versions[0] ?? ''), unseen: false, rerunning: false }] as const]
    : []))
}

function host(): EditorHost {
  return {
    run: vi.fn(), rerun: vi.fn(() => Promise.resolve()), pickAssets: vi.fn(), preview: vi.fn(), openNode: vi.fn(),
    importFiles: vi.fn(() => Promise.resolve([])),
    importInto: vi.fn(),
    close: vi.fn(),
  }
}

describe('the dv_shot_render chat card', () => {
  it('reads 渲染中… while the call runs, 已渲染 once it settled, and 生成失败 for a failed call', async () => {
    document.documentElement.lang = 'zh-CN'
    const mounted = await mountShotRender()
    const session = await mounted.runtime.sessions.add({ id: 's1' })
    const retained = mounted.runtime.sessions.retain(session)
    reference = retained
    const owner = (phase: 'start' | 'result', block: object) => ({
      callId: 'call-1', toolName: 'dv_shot_render', useDisclosure: () => [false, () => {}], openFile: () => {}, loadImage: () => Promise.resolve(''), phase, block,
    }) as never
    const card = mounted.runtime.renderSlot('tool.call.toolview', owner('start', { argsRaw: '{"model":"fasth3"}' }), {
      entryKey: 'dv_shot_render', session: retained, hookContext: { callId: 'call-1', assistant: undefined },
    })
    expect(card.container.textContent).toContain('渲染中…')
    card.update(owner('result', { call: { argsRaw: '{"model":"fasth3"}' } }))
    expect(card.container.textContent).toContain('已渲染')
    card.update(owner('result', { call: { argsRaw: '{"model":"fasth3"}' }, isError: true }))
    expect(card.container.textContent).toContain('生成失败')
  })

  it('registers at the default priority ahead of an operation row at priority 1, and leaves with the plugin', async () => {
    const { runtime: mounted, plugin, canvas, rows } = await mountShotRender()
    const entries = () => mounted.slots.entries('tool.call.toolview')
    // The operation row that @dv/ui-composer registers for every operation tool.
    await mounted.mount({
      inject: ['slots'],
      apply: (ctx: Context) => { ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'dv_shot_render', priority: 1 }, () => null)) },
    })
    await vi.waitFor(() => { expect(entries()).toHaveLength(2) })
    // The slot sorts a key's entries by ascending priority, and the first one renders.
    expect(entries().map(entry => [entry.options.key, entry.options.priority ?? 0])).toEqual([['dv_shot_render', 0], ['dv_shot_render', 1]])
    const own = () => ({
      types: canvas.nodeTypes.getSnapshot().filter(type => type.id === '@dv/ui-shot-render').map(type => type.type),
      editor: mounted.slots.entries('dv.canvas.editor').map(entry => entry.options.key).filter(key => key === 'shot'),
      history: rows.getSnapshot().map(row => row.match),
      bars: mounted.ctx.dvComposer.paramBars.getSnapshot().map(bar => bar.owner),
    })
    expect(own()).toEqual({ types: ['shot'], editor: ['shot'], history: ['shot.render'], bars: ['@dv/ui-shot-render'] })

    await plugin.dispose()
    expect(entries().map(entry => entry.options.priority)).toEqual([1])
    expect(own()).toEqual({ types: [], editor: [], history: [], bars: [] })
  })
})

describe('the shot node type', () => {
  it('draws the nodes of kind shot, labeled 镜头 / Shot, with the shot status words', async () => {
    const { canvas } = await mountShotRender()
    const type = canvas.nodeTypes.getSnapshot().find(entry => entry.id === '@dv/ui-shot-render')
    document.documentElement.lang = 'zh-CN'
    expect([type?.type, type?.label(), type?.status?.running(), type?.status?.failed()]).toEqual(['shot', '镜头', '渲染中…', '生成失败'])
    document.documentElement.lang = 'en'
    expect([type?.label(), type?.status?.running()]).toEqual(['Shot', 'Rendering…'])
    expect([...shotsOf(canvas).keys()]).toEqual(['g1', 'g2'])
  })
})

describe('the shot render takes', () => {
  it('compose with the shot\'s words and the video model\'s chips, offering references to a reference model and none to a text model (t2v)', async () => {
    document.documentElement.lang = 'zh-CN'
    const { runtime: mounted, canvas } = await mountShotRender()
    const state = fixtureState()
    const t2v = { task: 't2v', model: 'fastt2v' }
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g2' ? { ...entry, params: { ...entry.params, ...t2v } } : entry)
    const takes = shotsOf(canvas, state)
    const editor = mounted.renderSlot('dv.canvas.editor', { staged: [], node: takes.get('g1')!, state, operations: OPERATIONS, host: host() }, { entryKey: 'shot' })
    await waitFor(() => { expect(editor.view.getByRole('button', { name: '添加素材' })).toBeTruthy() })
    expect(editor.view.getByRole('button', { name: '渲染新版本' })).toBeTruthy()
    expect(editor.container.querySelector('[data-composer-input]')?.getAttribute('data-placeholder')).toBe('描述画面，输入 @ 引用素材')
    expect([...editor.container.querySelectorAll('[data-param-chip]')].map(chip => chip.getAttribute('data-param-chip')))
      .toEqual(['seed', 'aspect', 'loop', 'extra', 'aspect_ratio', 'resolution', 'duration_sec'])
    editor.update({ staged: [], node: takes.get('g2')!, state, operations: OPERATIONS, host: host() }, { entryKey: 'shot' })
    await waitFor(() => { expect(editor.view.getByTestId('dv-canvas-render-mode').textContent).toBe('fastt2v · 文字生成') })
    expect(editor.view.queryByRole('button', { name: '添加素材' })).toBeNull()
    expect(editor.view.getByRole('button', { name: '渲染新版本' })).toBeTruthy()
  })

  it('show the continuation_seconds chip only for a take that continues a video, with its value', async () => {
    const { runtime: mounted, canvas } = await mountShotRender()
    const render = OPERATIONS[0]!
    const operations: WireOperation[] = [{
      ...render,
      inputs: { ...render.inputs, continuation_video: { type: 'video', description: 'Previous shot video.' } },
      params: { ...render.params, continuation_seconds: { type: 'number', description: 'Tail seconds.' } },
    }, ...OPERATIONS.slice(1)]
    const state = fixtureState()
    const continuation = { role: 'continuation_video', ref: { record: 'g1', output: 0 }, resolved_asset: 'shot1.mp4' }
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g2'
      ? { ...entry, inputs: [continuation], params: { ...entry.params, continuation_seconds: 3 } }
      : entry)
    const takes = shotsOf(canvas, state)
    const chipsOf = (container: HTMLElement): (string | null)[] => [...container.querySelectorAll('[data-param-chip]')]
      .map(chip => chip.getAttribute('data-param-chip'))
    const editor = mounted.renderSlot('dv.canvas.editor', { node: takes.get('g1')!, state, operations, host: host() }, { entryKey: 'shot' })
    await waitFor(() => { expect(chipsOf(editor.container)).toContain('duration_sec') })
    expect(chipsOf(editor.container)).not.toContain('continuation_seconds')
    editor.update({ node: takes.get('g2')!, state, operations, host: host() }, { entryKey: 'shot' })
    await waitFor(() => { expect(chipsOf(editor.container)).toContain('continuation_seconds') })
    expect(editor.container.querySelector<HTMLInputElement>('input[data-param-chip="continuation_seconds"]')?.value).toBe('3')
  })

  it('draw the still output on the take card in place of the video', async () => {
    const { runtime: mounted, canvas } = await mountShotRender()
    const state = fixtureState()
    const node = shotsOf(canvas, state).get('g1')!
    const assets = Object.fromEntries(state.assets.map(entry => [entry.id, entry]))
    const card = mounted.renderSlot('dv.canvas.card', { node, state, session: null, selected: false, above: null, assets, textScale: 1, host: host() }, { entryKey: 'shot' })
    expect(card.container.querySelector('img')?.getAttribute('src')).toBe('/dv/assets/shot1-last.png')
    expect(card.container.querySelector('video')).toBeNull()
  })
})

describe('the parameter bar of shot.render', () => {
  it('offers the aspect ratios, resolutions and whole seconds that a model schema lists, with the call\'s values', () => {
    const chips = shotRenderBar.chips({ schema: MODELS[0]?.schema, params: { aspect_ratio: '9:16', duration_sec: 3 }, operation: OPERATIONS[0]! })
    expect(chips.map(chip => chip.kind === 'menu' ? [chip.key, chip.value, chip.options.map(option => option.label)] : chip)).toEqual([
      ['aspect_ratio', '9:16', ['16:9', '9:16']], ['resolution', '', ['720p']], ['duration_sec', '3', ['1', '2', '3', '4', '5']],
    ])
    expect(chips[2]?.kind === 'menu' && chips[2].options[1]?.patch).toEqual({ duration_sec: 2 })
  })

  it('gives no chip and no filter for a schema that the catalog does not know, and text fields for lists that a schema lacks', () => {
    const unknown = shotRenderBar.chips({ schema: null, params: {}, operation: OPERATIONS[0]! })
    expect([unknown, shotRenderBar.candidates(null)]).toEqual([[], null])
    const chips = shotRenderBar.chips({ schema: {}, params: {}, operation: OPERATIONS[0]! })
    expect(chips.map(chip => [chip.key, chip.kind])).toEqual([['aspect_ratio', 'text'], ['resolution', 'text'], ['duration_sec', 'menu']])
  })

  it('reads the reference filter from media types listed or keyed, with the count when the schema gives one', () => {
    expect([
      shotRenderBar.candidates(MODELS[0]?.schema),
      shotRenderBar.candidates({ inputs: { reference: { media_types: ['image', 7] } } }),
      shotRenderBar.candidates(MODELS[1]?.schema),
    ]).toEqual([
      { mediaTypes: ['image'], maxReferences: 2 }, { mediaTypes: ['image'], maxReferences: null }, { mediaTypes: [], maxReferences: null },
    ])
  })
})

/** The declarations of the inspector's verification and prompt rewrite, which the shot editor's sections run. */
const INSPECT: WireOperation[] = [
  { name: 'inspect.verify', version: '1', description: 'Verify.', inputs: {}, params: {}, outputs: [], deterministic: false, resource: 'none' },
  { name: 'inspect.improve_prompt', version: '1', description: 'Improve.', inputs: {}, params: {}, outputs: [], deterministic: false, resource: 'none' },
]

/** A finished verification of `shot1.mp4`, the video of shot g1, whose prompt it checked; a null report leaves the record without one. */
function verification(id: string, report: Record<string, unknown> | null, extra: Partial<ProjectRecord> = {}): ProjectRecord {
  return record({
    id, operation: 'inspect.verify', surface: 'canvas', inputs: [{ role: 'video', ref: { record: 'g1', output: 0 }, resolved_asset: 'shot1.mp4' }],
    outputs: ['frames.jpg'], created_at: '2026-10-06T00:00:00Z', ...report === null ? {} : { report: { prompt_record: 'g1', ...report } }, ...extra,
  })
}

/** A report with one check of each verdict, a sound check, and one change of the review. */
const REPORT = {
  checks: [
    { check: 'Is it night?', verdict: 'met', evidence: 'Frames 1-8 are dark.' },
    { check: 'Is it raining?', verdict: 'not_met', evidence: 'No rain in any frame.' },
    { check: 'Is the hero walking?', verdict: 'unsure', evidence: '' },
  ],
  audio_checks: ['Is rain audible?'], met: 1, not_met: 1, unsure: 1,
  checks_from: null,
  review_changes: [{ kind: 'split', check: 'Is it a rainy night?', into: ['Is it night?', 'Is it raining?'], reason: 'Two facts.' }],
}

/** The fixture with extra records after its own. */
function stateWith(...records: ProjectRecord[]) {
  const state = fixtureState()
  state.components.proj.records = [...state.components.proj.records, ...records]
  return state
}

describe('the verification section of the shot editor', () => {
  async function editorOf(state: ReturnType<typeof fixtureState>, operations: WireOperation[] = [...OPERATIONS, ...INSPECT]) {
    document.documentElement.lang = 'zh-CN'
    const { runtime: mounted, canvas } = await mountShotRender()
    const editorHost = host()
    const view = mounted.renderSlot('dv.canvas.editor', { staged: [], node: shotsOf(canvas, state).get('g1')!, state, operations, host: editorHost }, { entryKey: 'shot' })
    return { view, editorHost }
  }

  it('shows nothing while inspect.verify is not declared, and a 验证片段 button that verifies the take\'s video once it is', async () => {
    const hidden = await editorOf(fixtureState(), OPERATIONS)
    expect(hidden.view.view.queryByTestId('dv-verify')).toBeNull()
    cleanup()
    const { view, editorHost } = await editorOf(fixtureState())
    expect(view.view.getByRole('button', { name: '验证片段' }).title).toContain('同一段 prompt 验证过的话沿用那次的问题')
    fireEvent.click(view.view.getByRole('button', { name: '验证片段' }))
    expect(editorHost.run).toHaveBeenCalledWith(expect.objectContaining({ operation: 'inspect.verify', inputs: [{ role: 'video', ref: 'g1#0' }], params: {} }))
    expect(view.view.queryByRole('button', { name: '重新生成问题' })).toBeNull()
  })

  it('reads 验证中… while the verification runs and shows its failure', async () => {
    const running = await editorOf(stateWith(verification('v1', null, { status: 'running' })))
    expect(running.view.view.getByRole('button', { name: '验证中…' })).toMatchObject({ disabled: true, title: '' })
    cleanup()
    const failed = await editorOf(stateWith(verification('v1', null, { status: 'failed', error: { code: 'operation_failed', message: 'no model' } })))
    expect(failed.view.view.getByRole('note').textContent).toBe('验证失败：no model')
    cleanup()
    const cancelled = await editorOf(stateWith(verification('v1', null, { status: 'cancelled' })))
    expect(cancelled.view.view.getByRole('note').textContent).toBe('验证失败：')
  })

  it('shows no list, frames or sound checks that a verification lacks, and a removed check without its reason', async () => {
    const report = {
      ...REPORT, checks: [{ check: 'Is it night?', verdict: 'met', evidence: '' }], audio_checks: [], met: 1, not_met: 0, unsure: 0,
      review_changes: [{ kind: 'removed', check: 'Is anyone there?', into: [], reason: '' }],
    }
    const { view } = await editorOf(stateWith(verification('v1', report, { outputs: [] })))
    expect(view.view.getByTestId('dv-verify-summary').querySelector('ul')).toBeNull()
    fireEvent.click(view.view.getByRole('button', { name: '查看详情' }))
    const details = view.view.getByRole('dialog', { name: '验证详情' })
    expect([details.querySelector('img'), within(details).queryByText('未检查（需要听声音）')]).toEqual([null, null])
    fireEvent.click(within(details).getByRole('button', { name: '问题检查：1 处修改' }))
    expect(within(details).getByTestId('dv-verify-review').querySelector('li')?.textContent).toBe('删掉Is anyone there?')
  })

  it('sums up a finished verification with where its checks came from and the checks not met or unsure, and verifies again with the same checks', async () => {
    const { view, editorHost } = await editorOf(stateWith(verification('v1', REPORT)))
    const summary = view.view.getByTestId('dv-verify-summary')
    const counts = within(summary).getByTestId('dv-verify-counts')
    expect([...counts.children].map(count => [(count.firstElementChild as HTMLElement).style.background, count.textContent]))
      .toEqual([['var(--dv-ok)', '1 项符合'], ['var(--dv-danger)', '1 项不符合'], ['var(--dv-text-3)', '1 项看不出']])
    expect(within(summary).getByTestId('dv-verify-source').textContent).toBe('这次新生成了 3 个问题')
    expect([...summary.querySelectorAll('li')].map(row => [row.getAttribute('data-verdict'), row.textContent]))
      .toEqual([['not_met', '不符合Is it raining?'], ['unsure', '看不出Is the hero walking?']])
    expect(view.view.queryByTestId('dv-verify-result')).toBeNull()
    expect(view.view.queryByRole('button', { name: '重新生成问题' })).toBeNull()
    const again = view.view.getByRole('button', { name: '重新验证' })
    expect(again.title).toBe('用同一套问题重新判断这个片段，约 20 秒。')
    fireEvent.click(again)
    expect(editorHost.run).toHaveBeenCalledWith(expect.objectContaining({ operation: 'inspect.verify', params: {} }))
  })

  it('opens the details as a second page: frames, reused checks, the review, every check with its evidence, and the sound checks', async () => {
    const reused = verification('v2', { ...REPORT, checks_from: 'v1' }, { created_at: '2026-10-07T00:00:00Z' })
    const { view, editorHost } = await editorOf(stateWith(verification('v1', REPORT), reused))
    fireEvent.click(view.view.getByRole('button', { name: '查看详情' }))
    const details = within(view.view.getByRole('dialog', { name: '验证详情' }))
    expect(view.view.getByRole('dialog', { name: '验证详情' }).querySelector('img')?.getAttribute('src')).toBe('/dv/assets/frames.jpg')
    fireEvent.click(details.getByRole('button', { name: '查看验证用的画面' }))
    expect(editorHost.preview).toHaveBeenCalledWith('frames.jpg', expect.any(HTMLButtonElement))
    const reusedFrom = `问题沿用自 ${new Date('2026-10-06T00:00:00Z').toLocaleString()} 的验证`
    expect(within(view.view.getByTestId('dv-verify-summary')).getByTestId('dv-verify-source').textContent).toBe(reusedFrom)
    expect(details.getByTestId('dv-verify-source').textContent).toBe(reusedFrom)
    expect(document.activeElement).toBe(details.getByRole('button', { name: '← 返回' }))
    const review = details.getByRole('button', { name: '问题检查：1 处修改' })
    review.focus()
    fireEvent.click(review)
    // The details took focus when they opened; opening the review keeps it on the review's button.
    expect(document.activeElement).toBe(review)
    expect(details.getByTestId('dv-verify-review').querySelector('li')?.textContent).toBe('拆分Is it a rainy night? → Is it night? / Is it raining?Two facts.')
    expect(details.getAllByRole('listitem').filter(row => row.hasAttribute('data-verdict')).map(row => row.textContent)).toEqual([
      '符合Is it night?Frames 1-8 are dark.', '不符合Is it raining?No rain in any frame.', '看不出Is the hero walking?',
    ])
    expect(details.getByText('Is rain audible?')).toBeTruthy()
    // Escape closes the details, and only them, wherever focus is.
    const beyond = vi.fn()
    window.addEventListener('keydown', beyond)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    window.removeEventListener('keydown', beyond)
    expect([view.view.queryByRole('dialog', { name: '验证详情' }), beyond.mock.calls.length]).toEqual([null, 0])
    fireEvent.click(view.view.getByRole('button', { name: '查看详情' }))
    fireEvent.keyDown(view.view.getByRole('button', { name: '← 返回' }), { key: 'Enter' })
    fireEvent.click(view.view.getByRole('button', { name: '← 返回' }))
    expect(view.view.queryByRole('dialog', { name: '验证详情' })).toBeNull()
    expect(view.view.queryByRole('button', { name: '重新生成问题' })).toBeNull()
  })

  it('reads 问题没有修改 for a review that kept every check, shows no review before the review existed, and no result for a report it cannot read', async () => {
    const kept = await editorOf(stateWith(verification('v1', { ...REPORT, review_changes: [] })))
    fireEvent.click(kept.view.view.getByRole('button', { name: '查看详情' }))
    fireEvent.click(kept.view.view.getByRole('button', { name: '问题检查：问题没有修改' }))
    expect(kept.view.view.getByTestId('dv-verify-review').querySelector('li')).toBeNull()
    cleanup()
    const lost = await editorOf(stateWith(verification('v1', { ...REPORT, checks_from: 'v0' })))
    expect(lost.view.view.getByTestId('dv-verify-source').textContent).toBe('问题沿用自之前的验证')
    cleanup()
    const { review_changes: _changes, checks_from: _from, ...old } = REPORT
    const before = await editorOf(stateWith(verification('v1', old)))
    fireEvent.click(before.view.view.getByRole('button', { name: '查看详情' }))
    expect(before.view.view.queryByTestId('dv-verify-review')).toBeNull()
    expect(within(before.view.view.getByRole('dialog', { name: '验证详情' })).getByTestId('dv-verify-source').textContent).toBe('这次新生成了 3 个问题')
    cleanup()
    for (const broken of [
      { ...REPORT, checks: [{ check: 'Is it night?', verdict: 'maybe', evidence: '' }] }, { ...REPORT, audio_checks: [1] },
      { ...REPORT, review_changes: [{ kind: 'merged', check: '', into: [], reason: '' }] }, { ...REPORT, review_changes: 'none' }, { ...REPORT, met: '1' },
      { ...REPORT, checks: [null] }, { ...REPORT, review_changes: [null] }, { ...REPORT, review_changes: [{ kind: 'split', check: '', into: 'x', reason: '' }] },
    ]) {
      const unreadable = await editorOf(stateWith(verification('v1', broken)))
      expect(unreadable.view.view.queryByTestId('dv-verify-summary')).toBeNull()
      cleanup()
    }
    const without = await editorOf(stateWith(verification('v1', null)))
    expect(without.view.view.queryByTestId('dv-verify-summary')).toBeNull()
  })

  it('improves the prompt of a verification with checks not met, and hands the new prompt to the composer', async () => {
    const improve = (extra: Partial<ProjectRecord>) => record({ id: 'i1', operation: 'inspect.improve_prompt', params: { verification: 'v1' }, created_at: '2026-10-08T00:00:00Z', ...extra })
    const first = await editorOf(stateWith(verification('v1', REPORT)))
    fireEvent.click(first.view.view.getByRole('button', { name: '优化 prompt' }))
    expect(first.editorHost.run).toHaveBeenCalledWith(expect.objectContaining({ operation: 'inspect.improve_prompt', params: { verification: 'v1' } }))
    cleanup()
    const busy = await editorOf(stateWith(verification('v1', REPORT), improve({ status: 'running' })))
    expect(busy.view.view.getByRole('button', { name: '优化中…' })).toHaveProperty('disabled', true)
    cleanup()
    const failed = await editorOf(stateWith(verification('v1', REPORT), improve({ status: 'failed', error: { code: 'operation_failed', message: 'cut off' } })))
    expect(failed.view.view.getByRole('note').textContent).toBe('优化失败：cut off')
    cleanup()
    const cancelled = await editorOf(stateWith(verification('v1', REPORT), improve({ status: 'cancelled' })))
    expect(cancelled.view.view.getByRole('note').textContent).toBe('优化失败：')
    cleanup()
    const prompt = 'hero walks through the heavy rain at night in the city'
    const done = await editorOf(stateWith(verification('v1', REPORT), improve({ report: { prompt, changes: ['Added heavy rain.', 3] } })))
    fireEvent.click(done.view.view.getByRole('button', { name: '查看 prompt' }))
    const improved = done.view.view.getByTestId('dv-improved-prompt')
    expect(improved.querySelector('li')?.textContent).toBe('Added heavy rain.')
    expect([...improved.querySelectorAll('[data-change]')].map(part => [part.getAttribute('data-change'), part.textContent])).toEqual([['added', 'heavy ']])
    fireEvent.click(within(improved).getByRole('button', { name: '更新当前 prompt' }))
    expect(done.view.view.getByRole('status').textContent).toBe('已替换上方的 prompt，点生成新版本即可渲染。')
    // The rewritten prompt is not rendered yet, so no version's prompt in the history is current.
    fireEvent.click(done.view.view.getByRole('button', { name: /Prompt 历史/ }))
    expect(within(done.view.view.getByTestId('dv-prompt-history')).queryByText('输入框中')).toBeNull()
    fireEvent.click(done.view.view.getByRole('button', { name: '收起 prompt' }))
    expect(done.view.view.queryByTestId('dv-improved-prompt')).toBeNull()
    cleanup()
    const fine = await editorOf(stateWith(verification('v1', { ...REPORT, not_met: 0, unsure: 0 })))
    expect(fine.view.view.queryByRole('button', { name: '优化 prompt' })).toBeNull()
  })

  it('shows the new prompt whole when the take has no prompt, and no improved prompt it cannot read', async () => {
    const state = stateWith(
      verification('v1', REPORT),
      // Rewritten prompts that were never rendered, which have no entry.
      record({ id: 'i1', operation: 'inspect.improve_prompt', params: { verification: 'v1' }, report: { prompt: 'rain', changes: [] } }),
    )
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g1' ? { ...entry, params: { ...entry.params, prompt: 7 } } : entry)
    const whole = await editorOf(state)
    fireEvent.click(whole.view.view.getByRole('button', { name: '查看 prompt' }))
    const improved = whole.view.view.getByTestId('dv-improved-prompt')
    expect([improved.querySelector('ul'), improved.querySelector('[data-testid="dv-prompt-diff"]'), improved.querySelector('p')?.textContent]).toEqual([null, null, 'rain'])
    cleanup()
    const unreadable = await editorOf(stateWith(
      verification('v1', REPORT), record({ id: 'i1', operation: 'inspect.improve_prompt', params: { verification: 'v1' }, report: { changes: [] } }),
    ))
    expect(unreadable.view.view.queryByRole('button', { name: '查看 prompt' })).toBeNull()
  })
})

describe('the prompt history of the shot editor', () => {
  it('lists one prompt per version newest first, without the rewritten prompts, compares each with the composer\'s, and uses one', async () => {
    document.documentElement.lang = 'zh-CN'
    const { runtime: mounted, canvas } = await mountShotRender()
    const state = stateWith(
      // A rewritten prompt that was never rendered, which has no entry.
      verification('v1', REPORT),
      record({ id: 'i1', operation: 'inspect.improve_prompt', params: { verification: 'v1' }, report: { prompt: 'hero walks in the rain', changes: [] }, created_at: '2026-10-08T00:00:00Z' }),
    )
    const view = mounted.renderSlot('dv.canvas.editor', { staged: [], node: shotsOf(canvas, state).get('g1')!, state, operations: [...OPERATIONS, ...INSPECT], host: host() }, { entryKey: 'shot' })
    const toggle = view.view.getByRole('button', { name: 'Prompt 历史（2）' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    const rows = () => [...view.view.getByTestId('dv-prompt-history').querySelectorAll('li')]
    expect(rows().map(row => [row.getAttribute('data-entry'), row.querySelector('span')?.textContent])).toEqual([
      ['g3', '渲染 v2'], ['g1', '渲染 v1（原始）'],
    ])
    expect(within(rows()[1]!).getByText('输入框中')).toBeTruthy()
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '对比' }))
    expect([...rows()[0]!.querySelectorAll('[data-change]')].map(part => [part.getAttribute('data-change'), part.textContent]))
      .toEqual([['added', ','], ['removed', 'through the rain at night in the city'], ['added', 'wider']])
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '收起对比' }))
    expect(rows()[0]!.querySelector('[data-testid="dv-prompt-diff"]')).toBeNull()
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: '使用这个' }))
    expect(within(rows()[0]!).getByText('输入框中')).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    expect(view.view.getByTestId('dv-prompt-history').querySelector('ol')).toBeNull()
    // A version whose prompt is not text has no entry.
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g3' ? { ...entry, params: { ...entry.params, prompt: 7 } } : entry)
    view.update({ staged: [], node: shotsOf(canvas, state).get('g1')!, state, operations: [...OPERATIONS, ...INSPECT], host: host() }, { entryKey: 'shot' })
    expect(view.view.getByRole('button', { name: 'Prompt 历史（1）' })).toBeTruthy()
    // A take without a prompt has no history.
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g2' ? { ...entry, params: { ...entry.params, prompt: 7 } } : entry)
    view.update({ staged: [], node: shotsOf(canvas, state).get('g2')!, state, operations: [...OPERATIONS, ...INSPECT], host: host() }, { entryKey: 'shot' })
    await waitFor(() => { expect(view.view.queryByTestId('dv-prompt-history')).toBeNull() })
  })

  it('marks only the version on show of two versions with the same prompt', async () => {
    document.documentElement.lang = 'zh-CN'
    const { runtime: mounted, canvas } = await mountShotRender()
    const state = fixtureState()
    const g1Prompt = state.components.proj.records.find(entry => entry.id === 'g1')?.params['prompt']
    state.components.proj.records = state.components.proj.records.map(entry => entry.id === 'g3' ? { ...entry, params: { ...entry.params, prompt: g1Prompt } } : entry)
    const view = mounted.renderSlot('dv.canvas.editor', { staged: [], node: shotsOf(canvas, state).get('g1')!, state, operations: [...OPERATIONS, ...INSPECT], host: host() }, { entryKey: 'shot' })
    fireEvent.click(view.view.getByRole('button', { name: 'Prompt 历史（2）' }))
    const rows = [...view.view.getByTestId('dv-prompt-history').querySelectorAll('li')]
    expect(rows.map(row => [row.getAttribute('data-entry'), within(row).queryByText('输入框中') !== null])).toEqual([['g3', false], ['g1', true]])
  })

  it('starts the composer over from each used prompt, without an unsent edit of the same prompt', async () => {
    document.documentElement.lang = 'zh-CN'
    const { runtime: mounted, canvas } = await mountShotRender()
    const state = fixtureState()
    const view = mounted.renderSlot('dv.canvas.editor', { staged: [], node: shotsOf(canvas, state).get('g1')!, state, operations: [...OPERATIONS, ...INSPECT], host: host() }, { entryKey: 'shot' })
    const seed = (): HTMLInputElement | null => view.container.querySelector<HTMLInputElement>('[data-param-chip="seed"]')
    const composed = async (prompt: string, seedValue: string): Promise<void> => {
      await waitFor(() => { expect([view.container.querySelector('[data-composer-input]')?.textContent, seed()?.value]).toEqual([prompt, seedValue]) })
    }
    await composed('hero walks through the rain at night in the city', '')
    fireEvent.change(seed()!, { target: { value: '5' } })
    fireEvent.click(view.view.getByRole('button', { name: 'Prompt 历史（2）' }))
    const use = (id: string): void => {
      fireEvent.click(within(view.container.querySelector<HTMLElement>(`[data-entry="${id}"]`)!).getByRole('button', { name: '使用这个' }))
    }
    use('g3')
    await composed('hero walks, wider', '')
    fireEvent.change(seed()!, { target: { value: '6' } })
    // The take's own prompt again, whose unsent edit is stored, and the other version's prompt again.
    use('g1')
    await composed('hero walks through the rain at night in the city', '')
    use('g3')
    await composed('hero walks, wider', '')
  })
})

describe('ui-shot-render apply', () => {
  it('keeps the host Loader entry inert', () => {
    expect(hostApply).not.toThrow()
  })
})


it('offers only provider-published discrete durations', () => {
  const chips = shotRenderBar.chips({ operation: OPERATIONS[0]!,
    schema: { duration_sec: { min: 4, max: 8, values: [4, 5.875, 8] } }, params: { duration_sec: 5.875 } })
  const duration = chips.find(chip => chip.key === 'duration_sec')
  expect(duration?.kind === 'menu' ? duration.options.map(option => option.patch['duration_sec']) : []).toEqual([4, 5.875, 8])
  expect(duration?.kind === 'menu' ? [duration.value, duration.options.map(option => option.label)] : []).toEqual(['5.875', ['4', '5.875', '8']])
})
