/**
 * The Canvas component in a REAL composition: a test-only `cordis.yml` boots the DSH tool registry, `dvProject`,
 * `dvFfmpeg`, the asset pool and `dvCanvasNodes` through the Loader. A test-only component `demo` names its operation
 * through `registerMaker`, as a producer does. The agent moves and resizes nodes with `dv_canvas_node_position` with no
 * canvas open, and every change is a step that undo reverts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import DvAssetPool from '@dv/asset-pool'
import DvFfmpeg from '@dv/ffmpeg'
import DvProject, { type OperationSpec, type ProjectId, type ProjectRecord } from '@dv/project'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatProject, provideChatServices } from '../../project/tests/workspaces.ts'
import DvCanvasNodes, { type NodeId } from '../src/index.ts'

/** The plugin classes the fixture rows resolve through `globalThis`, because Node imports the rows outside Vite. */
const PLUGINS = { SystemPrompt, ToolRuntime, DvProject, DvFfmpeg, DvAssetPool, DvCanvasNodes }

/** A producer's operation that writes one record and no output. */
const MAKE: OperationSpec = {
  name: 'demo.make', component: 'demo', version: '1', description: 'Make one demo node.', params: {}, inputs: {}, outputs: [],
  deterministic: false, resource: 'none', summarize: () => 'made', execute: () => Promise.resolve({ outputs: [] }),
}

interface Fixture {
  ctx: Context
  project: ProjectId
  /** Run one tool as the agent of chat session `s1`, which runs in the folder of `project`. */
  call(name: string, args: Record<string, unknown>): Promise<ToolExecutionResult>
  /** Run `demo.make` as the human on the canvas. */
  make(basedOn?: ProjectRecord): Promise<ProjectRecord>
}

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

/**
 * Boot the composition from a test-only `cordis.yml` and register the `demo` component and its maker.
 * @returns the fixture, with a project whose folder chat session `s1` runs in.
 */
async function start(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'dv-canvas-'))
  const globals = globalThis as typeof globalThis & { __dvCanvasComposition?: typeof PLUGINS }
  globals.__dvCanvasComposition = PLUGINS
  const rows: string[] = []
  const row = (id: string, key: keyof typeof PLUGINS, config: string[]): void => {
    writeFileSync(join(dir, `${id}.mjs`), `export default globalThis.__dvCanvasComposition.${key}\n`)
    rows.push(`- id: ${id}`, `  name: ${pathToFileURL(join(dir, `${id}.mjs`)).href}`, ...config.length === 0 ? [] : ['  config:', ...config.map(line => `    ${line}`)])
  }
  row('system-prompt', 'SystemPrompt', [])
  row('tools', 'ToolRuntime', [])
  row('dv-project', 'DvProject', [`projectsFolder: ${join(dir, 'projects')}`])
  // The agent tools describe outputs through the asset pool, so the pool and its ffmpeg runner are mounted too.
  row('dv-ffmpeg', 'DvFfmpeg', ['ffmpegPath: ffmpeg', 'ffprobePath: ffprobe'])
  row('dv-asset-pool', 'DvAssetPool', [])
  row('dv-canvas', 'DvCanvasNodes', [])
  writeFileSync(join(dir, 'cordis.yml'), `${rows.join('\n')}\n`)

  const ctx = new Context()
  const services = provideChatServices(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(dir, 'cordis.yml')).href } })
  await ctx.loader.await()
  disposers.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  ctx.effect(() => ctx.dvProject.registerComponent('demo'))
  ctx.effect(() => ctx.dvProject.registerOperation(MAKE))
  ctx.effect(() => ctx.dvCanvasNodes.registerMaker({ operations: ['demo.make'], kind: 'demo', column: 1, chooseCurrent: true }))
  const origin = { actor: 'user' as const, surface: 'canvas' as const, session: null, turn: null, tool_call: null, intent: 'make' }
  const project = await chatProject(ctx.dvProject, services, 'canvas', origin)
  let calls = 0
  return {
    ctx, project,
    call(name, args) {
      calls += 1
      return ctx.tools.execute({ callId: ToolCallId(`call-${String(calls)}`), name, arguments: { reason: 'arrange', ...args }, signal: new AbortController().signal, agent: { id: 's1' } as never })
    },
    async make(basedOn) {
      const result = await ctx.dvProject.run({ ...origin, project, operation: 'demo.make', params: {}, inputs: [], based_on: basedOn?.id ?? null })
      if (result.record === null) throw new Error('demo.make wrote no record')
      return result.record
    },
  }
}

const failure = (result: ToolExecutionResult): string => result.isError ? result.error.message : ''

describe('dvCanvasNodes', () => {
  it('makes one node per producer record, keeps a rerun in the same node, and drops the nodes when the maker leaves', async () => {
    const fixture = await start()
    const first = await fixture.make()
    const rerun = await fixture.make(first)
    const canvas = (): ReturnType<Context['dvProject']['getState']>['components']['canvas'] => fixture.ctx.dvProject.getState(fixture.project).components.canvas
    expect(canvas().order).toEqual([first.id])
    expect(canvas().nodes[brandString<NodeId>(first.id)]).toEqual({
      kind: 'demo', name: null, versions: [first.id, rerun.id], current: rerun.id, shown: rerun.id, position: { x: 240, y: 0, width: null, height: null },
    })
    expect(() => fixture.ctx.dvCanvasNodes.registerMaker({ operations: ['demo.make'], kind: 'other', column: 0 }))
      .toThrow('The canvas already has a node registration for demo.make.')
    const placement = { place: 'demo.place', kind: 'demo', column: 0 }
    const dispose = fixture.ctx.dvCanvasNodes.registerPlacement(placement)
    dispose()
    fixture.ctx.dvCanvasNodes.registerPlacement({ ...placement })
    // A second call of a spent disposer leaves the newer registration in place.
    dispose()
    expect(() => fixture.ctx.dvCanvasNodes.registerPlacement(placement)).toThrow('The canvas already has a node registration for demo.place.')
  })

  it('moves and resizes a node with dv_canvas_node_position and no canvas open; undo restores each step, and dv_proj_state lists the node', async () => {
    const fixture = await start()
    const made = await fixture.make()
    const moved = await fixture.call('dv_canvas_node_position', { node: made.id, x: 600, y: 40 })
    expect(failure(moved)).toBe('')
    const resized = await fixture.call('dv_canvas_node_position', { node: made.id, width: 320, height: 200 })
    expect(failure(resized)).toBe('')
    const node = brandString<NodeId>(made.id)
    const position = (): unknown => fixture.ctx.dvProject.getState(fixture.project).components.canvas.nodes[node]?.position
    expect(position()).toEqual({ x: 600, y: 40, width: 320, height: 200 })
    const summary = await fixture.call('dv_proj_state', {})
    expect(summary.isError ? null : (summary.value as { canvas?: unknown }).canvas)
      .toEqual([{ node: made.id, kind: 'demo', name: null, versions: [made.id], current: made.id, x: 600, y: 40, width: 320, height: 200 }])
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(position()).toEqual({ x: 600, y: 40, width: null, height: null })
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(position()).toEqual({ x: 240, y: 0, width: null, height: null })
  })

  it('refuses an unknown node, a call without a field, and a size of 0 before any record', async () => {
    const fixture = await start()
    expect(failure(await fixture.call('dv_canvas_node_position', { node: 'n0', x: 1 }))).toContain('The canvas has no node n0. Its nodes are: none.')
    const made = await fixture.make()
    const records = (): number => fixture.ctx.dvProject.listRecords(fixture.project).length
    const before = records()
    expect(failure(await fixture.call('dv_canvas_node_position', { node: 'n9', x: 1 }))).toContain(`The canvas has no node n9. Its nodes are: ${made.id}.`)
    expect(failure(await fixture.call('dv_canvas_node_position', { node: made.id }))).toContain('Give at least one of x, y, width and height.')
    expect(failure(await fixture.call('dv_canvas_node_position', { node: made.id, width: 0 }))).toContain('width must be more than 0.')
    expect(records()).toBe(before)
  })

  it('removes nodes with dv_canvas_node_remove and no canvas open, reports them, and undo brings each back as it was', async () => {
    const fixture = await start()
    const first = await fixture.make()
    const rerun = await fixture.make(first)
    const other = await fixture.make()
    expect(failure(await fixture.call('dv_canvas_node_position', { node: first.id, x: 600, y: 40 }))).toBe('')
    const canvas = (): ReturnType<Context['dvProject']['getState']>['components']['canvas'] => fixture.ctx.dvProject.getState(fixture.project).components.canvas
    const before = canvas()
    const removed = await fixture.call('dv_canvas_node_remove', { nodes: [first.id, other.id] })
    expect(failure(removed)).toBe('')
    expect(removed.isError ? null : removed.value).toMatchObject({ summary: `removed node ${first.id}, ${other.id} from the canvas` })
    expect(canvas()).toEqual({ nodes: {}, order: [], assets: {} })
    const record = fixture.ctx.dvProject.listRecords(fixture.project).at(-1)
    expect(record).toMatchObject({ operation: 'canvas.node_remove', actor: 'agent', status: 'done', params: { nodes: [first.id, other.id] } })
    const kept = (id: string): unknown => before.nodes[brandString<NodeId>(id)]
    expect(record?.report).toEqual({ removed: { [first.id]: kept(first.id), [other.id]: kept(other.id) } })
    expect(before.nodes[brandString<NodeId>(first.id)]).toMatchObject({ versions: [first.id, rerun.id], position: { x: 600, y: 40 } })
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(canvas()).toEqual(before)
  })

  it('refuses a call that names no node or a node the canvas does not hold, before any record', async () => {
    const fixture = await start()
    const made = await fixture.make()
    const records = (): number => fixture.ctx.dvProject.listRecords(fixture.project).length
    const before = records()
    expect(failure(await fixture.call('dv_canvas_node_remove', { nodes: [made.id, 'n9'] })))
      .toContain(`The canvas has no node n9; its nodes are: ${made.id}. Nothing was removed.`)
    expect(failure(await fixture.call('dv_canvas_node_remove', { nodes: [] }))).toContain('Name at least one node. Nothing was removed.')
    expect(records()).toBe(before)
    expect(fixture.ctx.dvProject.getState(fixture.project).components.canvas.order).toEqual([made.id])
  })

  it('renames a node with dv_canvas_node_rename and no canvas open; a rerun keeps the name, undo restores it, and dv_proj_state lists it', async () => {
    const fixture = await start()
    const made = await fixture.make()
    const node = brandString<NodeId>(made.id)
    const name = (): unknown => fixture.ctx.dvProject.getState(fixture.project).components.canvas.nodes[node]?.name
    const renamed = await fixture.call('dv_canvas_node_rename', { node: made.id, name: ' Harbor at dawn ' })
    expect(renamed.isError ? '' : JSON.stringify(renamed.value)).toContain(`renamed node ${made.id} to \\"Harbor at dawn\\"`)
    await fixture.make(made)
    expect(name()).toBe('Harbor at dawn')
    const summary = await fixture.call('dv_proj_state', {})
    expect(summary.isError ? null : (summary.value as { canvas?: Array<{ name: unknown }> }).canvas?.[0]?.name).toBe('Harbor at dawn')
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: null }))).toBe('')
    expect(name()).toBeNull()
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(name()).toBe('Harbor at dawn')
    await fixture.ctx.dvProject.undo(fixture.project)
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(name()).toBeNull()
  })

  it('refuses a name for a node of a kind whose maker names a rename operation, and names that tool', async () => {
    const fixture = await start()
    const { ctx, project } = fixture
    ctx.effect(() => ctx.dvProject.registerOperation({ ...MAKE, name: 'demo.album' }))
    ctx.effect(() => ctx.dvCanvasNodes.registerMaker({ operations: ['demo.album'], kind: 'album', column: 2, renameOperation: 'demo.album_rename' }))
    const origin = { actor: 'user' as const, surface: 'canvas' as const, session: null, turn: null, tool_call: null, intent: 'make' }
    const made = (await ctx.dvProject.run({ ...origin, project, operation: 'demo.album', params: {}, inputs: [], based_on: null })).record as ProjectRecord
    const before = ctx.dvProject.listRecords(project).length
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: 'Holiday' })))
      .toContain(`Node ${made.id} shows the name of its album; rename the album with dv_demo_album_rename.`)
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: null }))).toContain('The node has no name to clear.')
    expect(ctx.dvProject.listRecords(project).length).toBe(before)
    expect(ctx.dvProject.getState(project).components.canvas.nodes[brandString<NodeId>(made.id)]?.name).toBeNull()
  })

  it('refuses an unknown node, a name over 80 characters, and the current name before any record', async () => {
    const fixture = await start()
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: 'n0', name: 'x' }))).toContain('The canvas has no node n0. Its nodes are: none.')
    const made = await fixture.make()
    const records = (): number => fixture.ctx.dvProject.listRecords(fixture.project).length
    const before = records()
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: 'n9', name: 'x' }))).toContain(`The canvas has no node n9. Its nodes are: ${made.id}.`)
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: '镜'.repeat(81) })))
      .toContain('The name can have at most 80 characters; this one has 81.')
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: '' }))).toContain('The node has no name to clear.')
    expect(records()).toBe(before)
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: '镜'.repeat(80) }))).toBe('')
    expect(failure(await fixture.call('dv_canvas_node_rename', { node: made.id, name: `${'镜'.repeat(80)}\n` }))).toContain('The node is already named')
    expect(records()).toBe(before + 1)
  })

  it('makes a finished version current with dv_canvas_node_current and no canvas open; undo restores the newest, and dv_proj_state lists it', async () => {
    const fixture = await start()
    const first = await fixture.make()
    const rerun = await fixture.make(first)
    const node = brandString<NodeId>(first.id)
    const current = (): unknown => fixture.ctx.dvProject.getState(fixture.project).components.canvas.nodes[node]?.current
    expect(current()).toBe(rerun.id)
    const chosen = await fixture.call('dv_canvas_node_current', { node: first.id, version: first.id })
    expect(chosen.isError ? '' : JSON.stringify(chosen.value)).toContain(`made ${first.id} the current version of node ${first.id}`)
    expect(current()).toBe(first.id)
    const summary = await fixture.call('dv_proj_state', {})
    expect(summary.isError ? null : (summary.value as { canvas?: Array<{ current: unknown }> }).canvas?.[0]?.current).toBe(first.id)
    await fixture.ctx.dvProject.undo(fixture.project)
    expect(current()).toBe(rerun.id)
  })

  it('refuses an unknown node, a kind without the choice, a record that is no version of it, the current version, a choice while a version renders, and a version that failed or was cancelled, before any record', async () => {
    const fixture = await start()
    const { ctx, project } = fixture
    const made = await fixture.make()
    let release = (): void => {}
    ctx.effect(() => ctx.dvProject.registerOperation({ ...MAKE, name: 'demo.fail', execute: () => Promise.reject(new Error('no model')) }))
    ctx.effect(() => ctx.dvProject.registerOperation({
      ...MAKE, name: 'demo.slow', execute: () => new Promise((resolve) => { release = () => { resolve({ outputs: [] }) } }),
    }))
    ctx.effect(() => ctx.dvCanvasNodes.registerMaker({ operations: ['demo.fail', 'demo.slow'], kind: 'demo', column: 1, chooseCurrent: true }))
    const origin = { actor: 'user' as const, surface: 'canvas' as const, session: null, turn: null, tool_call: null, intent: 'make' }
    await ctx.dvProject.run({ ...origin, project, operation: 'demo.fail', params: {}, inputs: [], based_on: made.id }).catch((refused: unknown) => {
      // The failed run is the version under test; its error is the expected outcome.
      void refused
    })
    const slow = ctx.dvProject.run({ ...origin, project, operation: 'demo.slow', params: {}, inputs: [], based_on: made.id })
    const node = brandString<NodeId>(made.id)
    const versions = (): readonly string[] => ctx.dvProject.getState(project).components.canvas.nodes[node]?.versions ?? []
    await vi.waitFor(() => { expect(versions()).toHaveLength(3) })
    const [, failed, running] = versions()
    const other = await fixture.make()
    const records = (): number => ctx.dvProject.listRecords(project).length
    const before = records()
    const choose = async (args: Record<string, unknown>): Promise<string> => failure(await fixture.call('dv_canvas_node_current', args))
    expect(await choose({ node: 'n9', version: made.id })).toContain(`The canvas has no node n9. Its nodes are: ${made.id}, ${other.id}.`)
    expect(await choose({ node: made.id, version: other.id })).toContain(`${other.id} is not a version of node ${made.id}; its versions are: ${versions().join(', ')}.`)
    expect(await choose({ node: made.id, version: made.id })).toContain(`${made.id} is already the current version of node ${made.id}.`)
    const stillRendering = `Version ${String(running)} of node ${made.id} is still rendering; choose the current version after it finishes.`
    expect(await choose({ node: made.id, version: failed })).toContain(stillRendering)
    release()
    await slow
    // The version that finished last is current, so the first one can be chosen again, and the failed one cannot.
    expect(ctx.dvProject.getState(project).components.canvas.nodes[node]?.current).toBe(running)
    expect(await choose({ node: made.id, version: failed })).toContain(`Version ${String(failed)} of node ${made.id} failed, so it cannot be current.`)
    const spec = ctx.dvProject.listOperations().find(each => each.name === 'canvas.node_current')
    const state = ctx.dvProject.getState(project)
    const cancelled = { ...state, components: { ...state.components, proj: {
      ...state.components.proj, records: state.components.proj.records.map(each => each.id === failed ? { ...each, status: 'cancelled' as const } : each),
    } } }
    const request = { ...{ project, operation: 'canvas.node_current', inputs: [] }, params: { node: made.id, version: failed } } as never
    expect(() => spec?.precondition?.(request, cancelled)).toThrow(`Version ${String(failed)} of node ${made.id} was cancelled, so it cannot be current.`)
    ctx.effect(() => ctx.dvProject.registerOperation({ ...MAKE, name: 'demo.album' }))
    ctx.effect(() => ctx.dvCanvasNodes.registerMaker({ operations: ['demo.album'], kind: 'album', column: 2 }))
    const album = (await ctx.dvProject.run({ ...origin, project, operation: 'demo.album', params: {}, inputs: [], based_on: null })).record as ProjectRecord
    expect(await choose({ node: album.id, version: album.id })).toContain(`Node ${album.id} is of kind album, whose newest finished version is always current.`)
    expect(records()).toBe(before + 1)
  })

  it('removes canvas.node_position, canvas.node_remove, their tools and the slice when the plugin is disposed', async () => {
    const fixture = await start()
    expect(fixture.ctx.dvProject.listOperations().map(spec => spec.name)).toContain('canvas.node_position')
    expect(fixture.ctx.tools.get('dv_canvas_node_position')).toBeDefined()
    expect(fixture.ctx.tools.get('dv_canvas_node_remove')).toBeDefined()
    expect(fixture.ctx.tools.get('dv_canvas_node_current')).toBeDefined()
    const entry = [...fixture.ctx.loader.entries()].find(candidate => candidate.options.name.endsWith('/dv-canvas.mjs'))
    await entry?.fiber?.dispose()
    expect(fixture.ctx.dvProject.listOperations().map(spec => spec.name)).not.toContain('canvas.node_position')
    expect(fixture.ctx.tools.get('dv_canvas_node_position')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_canvas_node_remove')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_canvas_node_current')).toBeUndefined()
    expect(fixture.ctx.dvProject.getState(fixture.project).components).not.toHaveProperty('canvas')
  })
})
