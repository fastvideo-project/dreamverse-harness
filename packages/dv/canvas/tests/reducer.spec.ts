/** The pure `canvas` reducer: each rule, replay of a shorter chain as an undo does, the free row, and the agent summary. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AssetId, ComponentStates, ProjectRecord, RecordId } from '@dv/project'
import { describe, expect, it } from 'vitest'
import { canvasReducer, COLUMN, ROW } from '../src/reducer.ts'
import type { AssetPlacement, NodeId, NodeMaker } from '../src/types.ts'

type Slice = ComponentStates['canvas']

const makers: NodeMaker[] = [
  { operations: ['shot.render'], kind: 'shot', column: 2, chooseCurrent: true },
  { operations: ['character.create'], kind: 'character', column: 0 },
  { operations: ['asset.import'], kind: 'asset', column: 0, makes: record => record.params['place'] === true },
  { operations: ['asset.placeholder'], kind: 'blank', column: 0, blank: true },
  { operations: ['timeline.place'], kind: 'timeline', column: 3, size: { width: 640, height: 390 }, renameOperation: 'timeline.rename' },
]
const placement: AssetPlacement = { place: 'asset.place', kind: 'asset', column: 0 }
const reducer = canvasReducer({
  maker: operation => makers.find(maker => maker.operations.includes(operation)),
  placement: operation => operation === placement.place ? placement : undefined,
  blank: kind => makers.some(maker => maker.blank === true && maker.kind === kind),
  renameOperation: kind => makers.find(maker => maker.kind === kind)?.renameOperation,
  size: kind => makers.find(maker => maker.kind === kind)?.size,
  choosesCurrent: kind => makers.some(maker => maker.kind === kind && maker.chooseCurrent === true),
})

let counter = 0

/** A record of one operation. */
function record(operation: string, fields: Partial<ProjectRecord> = {}): ProjectRecord {
  counter += 1
  return {
    id: brandString<RecordId>(`r${String(counter)}`), parents: [], kind: 'operation', component: operation.split('.')[0] ?? '', operation,
    operation_version: '1', actor: 'user', surface: 'canvas', turn: null, session: null, tool_call: null, intent: 'test', params: {},
    inputs: [], outputs: [], based_on: null, supersedes: [], deterministic: false, status: 'done', created_at: new Date().toISOString(),
    ...fields,
  }
}

const asset = (id: string): AssetId => brandString<AssetId>(id)
const inputs = (...ids: string[]): ProjectRecord['inputs'] => ids.map(id => ({ role: 'asset', ref: { asset: asset(id) }, resolved_asset: asset(id) }))

function reduceAll(records: readonly ProjectRecord[]): Slice {
  return records.reduce((slice, each) => reducer.reduce(slice, each), reducer.initial())
}

/** Each node as `id kind versions x,y width×height`. */
function nodesOf(slice: Slice): string[] {
  return slice.order.map((id) => {
    const node = slice.nodes[id]
    const at = node?.position
    return `${id} ${node?.kind ?? '?'} [${node?.versions.join(',') ?? ''}] ${String(at?.x)},${String(at?.y)} ${String(at?.width)}×${String(at?.height)}`
  })
}

describe('canvasReducer', () => {
  it('creates one node per record of a registered operation, in the first free row of its column, with the default size', () => {
    const first = record('shot.render', { status: 'running' })
    const second = record('shot.render', { status: 'failed' })
    const character = record('character.create')
    expect(nodesOf(reduceAll([first, second, character]))).toEqual([
      `${first.id} shot [${first.id}] ${String(2 * COLUMN)},0 null×null`,
      `${second.id} shot [${second.id}] ${String(2 * COLUMN)},${String(ROW)} null×null`,
      `${character.id} character [${character.id}] 0,0 null×null`,
    ])
  })

  it('adds a record based on any version of a node to that node, so a rerun of a rerun joins the first node', () => {
    const first = record('shot.render', { outputs: [asset('v1')] })
    const rerun = record('shot.render', { based_on: first.id, outputs: [asset('v2')], status: 'failed' })
    const again = record('shot.render', { based_on: rerun.id, outputs: [asset('v3')] })
    const slice = reduceAll([first, rerun, again])
    expect(nodesOf(slice)).toEqual([`${first.id} shot [${first.id},${rerun.id},${again.id}] ${String(2 * COLUMN)},0 null×null`])
    expect(slice.assets).toEqual({ v1: first.id, v2: first.id, v3: first.id })
  })

  it('makes the newest finished version current, keeps it while a newer one runs or fails, and has none before any finishes', () => {
    const first = record('shot.render', { status: 'running' })
    const id = brandString<NodeId>(first.id)
    expect(reduceAll([first]).nodes[id]?.current).toBeNull()
    const done = { ...first, status: 'done' as const }
    const running = record('shot.render', { based_on: first.id, status: 'running' })
    const failed = record('shot.render', { based_on: first.id, status: 'failed' })
    const currentOf = (records: ProjectRecord[]): unknown => reduceAll(records).nodes[id]?.current
    expect([currentOf([done, running]), currentOf([done, running, failed])]).toEqual([first.id, first.id])
    const finished = { ...running, status: 'done' as const }
    expect(reduceAll([done, finished, failed]).nodes[id]?.current).toBe(running.id)
  })

  it('shows the newest version in any status on the card, until a later choice shows the chosen one', () => {
    const first = record('shot.render')
    const failed = record('shot.render', { based_on: first.id, status: 'failed' })
    const id = brandString<NodeId>(first.id)
    const after = reduceAll([first, failed]).nodes[id]
    expect([after?.shown, after?.current]).toEqual([failed.id, first.id])
    const choose = record('canvas.node_current', { params: { node: first.id, version: first.id } })
    const chosen = reduceAll([first, failed, choose]).nodes[id]
    expect([chosen?.shown, chosen?.current]).toEqual([first.id, first.id])
    const retry = record('shot.render', { based_on: failed.id, status: 'running' })
    expect(reduceAll([first, failed, choose, retry]).nodes[id]?.shown).toBe(retry.id)
  })

  it('makes a chosen version current until a version that finishes later, and a shorter chain restores the earlier choice', () => {
    const first = record('shot.render')
    const rerun = record('shot.render', { based_on: first.id })
    const id = brandString<NodeId>(first.id)
    const choose = record('canvas.node_current', { based_on: rerun.id, params: { node: first.id, version: first.id } })
    const chosen = reduceAll([first, rerun, choose])
    expect([chosen.nodes[id]?.current, chosen.nodes[id]?.versions]).toEqual([first.id, [first.id, rerun.id]])
    const later = record('shot.render', { based_on: first.id })
    expect(reduceAll([first, rerun, choose, later]).nodes[id]?.current).toBe(later.id)
    expect(reduceAll([first, rerun]).nodes[id]?.current).toBe(rerun.id)
  })

  it('ignores a choice of a version that the node does not hold, of a node the canvas does not hold, or that has not finished', () => {
    const first = record('shot.render')
    const rerun = record('shot.render', { based_on: first.id })
    const other = record('shot.render')
    const id = brandString<NodeId>(first.id)
    const choices = [
      record('canvas.node_current', { params: { node: first.id, version: other.id } }),
      record('canvas.node_current', { params: { node: 'gone', version: first.id } }),
      record('canvas.node_current', { params: { node: first.id, version: first.id }, status: 'failed' }),
    ]
    const slice = reduceAll([first, rerun, other, ...choices])
    expect([slice.nodes[id]?.current, slice.order]).toEqual([rerun.id, [first.id, other.id]])
  })

  it('adds a version for a record of an unregistered operation based on a node, and creates a node when the base is in no node', () => {
    const character = record('character.create')
    const update = record('character.update', { based_on: character.id })
    const orphan = record('shot.render', { based_on: brandString<RecordId>('gone') })
    expect(nodesOf(reduceAll([character, update, orphan]))).toEqual([
      `${character.id} character [${character.id},${update.id}] 0,0 null×null`,
      `${orphan.id} shot [${orphan.id}] ${String(2 * COLUMN)},0 null×null`,
    ])
  })

  it('adds no version to a node of a kind that chooses its current version for a record of an operation that no maker of the kind names', () => {
    const shot = record('shot.render', { outputs: [asset('take')] })
    const verify = record('inspect.verify', { based_on: shot.id, outputs: [asset('frames')] })
    const slice = reduceAll([shot, verify])
    expect(slice.nodes[brandString<NodeId>(shot.id)]).toMatchObject({ versions: [shot.id], current: shot.id, shown: shot.id })
    expect(slice.assets).toEqual({ take: shot.id })
  })

  it('creates its own node for a record of a maker of another kind based on a node', () => {
    const shot = record('shot.render')
    const character = record('character.create', { based_on: shot.id })
    expect(nodesOf(reduceAll([shot, character]))).toEqual([
      `${shot.id} shot [${shot.id}] ${String(2 * COLUMN)},0 null×null`,
      `${character.id} character [${character.id}] 0,0 null×null`,
    ])
  })

  it('fills a blank node with the first record based on it in place of the blank version, in that record\'s maker\'s kind', () => {
    const blank = record('asset.placeholder')
    const shot = record('shot.render', { based_on: blank.id, outputs: [brandString<AssetId>('v1')] })
    const character = record('character.create', { based_on: shot.id })
    const slice = reduceAll([blank, shot, character])
    expect(nodesOf(slice)).toEqual([
      `${blank.id} shot [${shot.id}] 0,0 null×null`,
      `${character.id} character [${character.id}] 0,${String(ROW)} null×null`,
    ])
    expect(slice.assets).toEqual({ v1: blank.id })
    // The chain up to the blank record alone, as after an undo of the fill, holds the blank node again.
    expect(nodesOf(reduceAll([blank]))).toEqual([`${blank.id} blank [${blank.id}] 0,0 null×null`])
    const edit = record('note.edit', { based_on: blank.id })
    expect(nodesOf(reduceAll([blank, edit]))[0]).toBe(`${blank.id} blank [${edit.id}] 0,0 null×null`)
  })

  it('shows the record that fills a blank node at once and makes it current only once it has finished', () => {
    const blank = record('asset.placeholder')
    const running = record('shot.render', { based_on: blank.id, status: 'running' })
    const filled = reduceAll([blank, running]).nodes[brandString<NodeId>(blank.id)]
    expect([filled?.versions, filled?.shown, filled?.current]).toEqual([[running.id], running.id, null])
    const done = record('shot.render', { based_on: blank.id })
    const finished = reduceAll([blank, done]).nodes[brandString<NodeId>(blank.id)]
    expect([finished?.versions, finished?.shown, finished?.current]).toEqual([[done.id], done.id, done.id])
  })

  it('adds a later record based on the blank record to the filled node as its next version', () => {
    const blank = record('asset.placeholder')
    const first = record('shot.render', { based_on: blank.id })
    const second = record('shot.render', { based_on: blank.id })
    expect(nodesOf(reduceAll([blank, first, second]))).toEqual([`${blank.id} shot [${first.id},${second.id}] 0,0 null×null`])
  })

  it('moves a node for a position record based on it, and places assets for a placement record based on a node, without a version', () => {
    const shot = record('shot.render')
    const move = record('canvas.node_position', { based_on: shot.id, params: { node: shot.id, x: 600, y: 40 } })
    const place = record('asset.place', { based_on: shot.id, inputs: inputs('a1') })
    expect(nodesOf(reduceAll([shot, move, place]))).toEqual([
      `${shot.id} shot [${shot.id}] 600,40 null×null`,
      `${place.id} asset [${place.id}] 0,0 null×null`,
    ])
  })

  it('takes a record only when the maker filter accepts it', () => {
    const quiet = record('asset.import', { outputs: [asset('a1')] })
    const placed = record('asset.import', { params: { place: true }, outputs: [asset('a2')] })
    expect(nodesOf(reduceAll([quiet, placed]))).toEqual([`${placed.id} asset [${placed.id}] 0,0 null×null`])
  })

  it('places each input asset that no node shows, and removes an asset node as any other node', () => {
    const shot = record('shot.render', { outputs: [asset('v1')] })
    // An input whose asset is not resolved names no asset to place.
    const place = record('asset.place', { inputs: [...inputs('a1', 'v1', 'a2'), { role: 'asset', ref: { record: shot.id, output: 0 }, resolved_asset: null }] })
    const again = record('asset.place', { inputs: inputs('a1') })
    const remove = record('canvas.node_remove', { params: { nodes: [place.id] } })
    const placed = reduceAll([shot, place, again])
    expect(nodesOf(placed)).toEqual([
      `${shot.id} shot [${shot.id}] ${String(2 * COLUMN)},0 null×null`,
      `${place.id} asset [${place.id}] 0,0 null×null`,
      `${place.id}.2 asset [${place.id}] 0,${String(ROW)} null×null`,
    ])
    expect([placed.nodes[brandString<NodeId>(place.id)]?.asset, placed.nodes[brandString<NodeId>(`${place.id}.2`)]?.asset]).toEqual(['a1', 'a2'])
    expect(placed.nodes[brandString<NodeId>(place.id)]?.current).toBe(place.id)
    const after = reducer.reduce(placed, remove)
    expect(nodesOf(after)).toEqual([
      `${shot.id} shot [${shot.id}] ${String(2 * COLUMN)},0 null×null`,
      `${place.id}.2 asset [${place.id}] 0,${String(ROW)} null×null`,
    ])
    expect(after.assets).toEqual({ v1: shot.id, a2: `${place.id}.2` })
  })

  it('removes the named nodes with the assets they show, and keeps the other nodes and their edges\' sources', () => {
    const image = record('shot.render', { outputs: [asset('v1')] })
    const shot = record('shot.render', { inputs: inputs('v1'), outputs: [asset('v2')] })
    const character = record('character.create', { outputs: [asset('c1')] })
    const slice = reduceAll([image, shot, character, record('canvas.node_remove', { params: { nodes: [image.id, character.id] } })])
    expect(nodesOf(slice)).toEqual([`${shot.id} shot [${shot.id}] ${String(2 * COLUMN)},${String(ROW)} null×null`])
    expect(slice.assets).toEqual({ v2: shot.id })
  })

  it('brings a removed node back with its name, versions and position when a shorter chain replays, as an undo does', () => {
    const first = record('shot.render', { outputs: [asset('v1')] })
    const rerun = record('shot.render', { based_on: first.id, outputs: [asset('v2')] })
    const move = record('canvas.node_position', { params: { node: first.id, x: 600, y: 40, width: 320, height: 180 } })
    const before = reduceAll([first, rerun, move])
    const removed = reducer.reduce(before, record('canvas.node_remove', { params: { nodes: [first.id] } }))
    expect(removed).toEqual({ nodes: {}, order: [], assets: {} })
    expect(reduceAll([first, rerun, move])).toEqual(before)
    expect(nodesOf(before)).toEqual([`${first.id} shot [${first.id},${rerun.id}] 600,40 320×180`])
  })

  it('removes a node for a removal record based on its version, without a version', () => {
    const shot = record('shot.render', { outputs: [asset('v1')] })
    const remove = record('canvas.node_remove', { based_on: shot.id, params: { nodes: [shot.id] } })
    expect(reduceAll([shot, remove])).toEqual({ nodes: {}, order: [], assets: {} })
  })

  it('makes a new node for a later record based on a version of a removed node', () => {
    const first = record('shot.render', { outputs: [asset('v1')] })
    const remove = record('canvas.node_remove', { params: { nodes: [first.id] } })
    const rerun = record('shot.render', { based_on: first.id, outputs: [asset('v2')] })
    expect(nodesOf(reduceAll([first, remove, rerun]))).toEqual([`${rerun.id} shot [${rerun.id}] ${String(2 * COLUMN)},0 null×null`])
  })

  it('keeps a node removed while its newest version is running, after the render finishes', () => {
    const running = record('shot.render', { status: 'running' })
    const remove = record('canvas.node_remove', { params: { nodes: [running.id] } })
    expect(nodesOf(reduceAll([running, remove]))).toEqual([])
    expect(nodesOf(reduceAll([{ ...running, status: 'done', outputs: [asset('v1')] }, remove]))).toEqual([])
  })

  it('ignores a placement that has not finished', () => {
    expect(nodesOf(reduceAll([record('asset.place', { inputs: inputs('a1'), status: 'failed' })]))).toEqual([])
  })

  it('sets the given position fields of a node, and a shorter chain, as an undo replays it, restores the earlier position', () => {
    const shot = record('shot.render')
    const move = record('canvas.node_position', { params: { node: shot.id, x: 600, y: 40 } })
    const resize = record('canvas.node_position', { params: { node: shot.id, width: 320, height: 200 } })
    const unknown = record('canvas.node_position', { params: { node: 'gone', x: 1 } })
    const pending = record('canvas.node_position', { params: { node: shot.id, x: 9 }, status: 'pending' })
    expect(nodesOf(reduceAll([shot, move, resize, unknown, pending]))).toEqual([`${shot.id} shot [${shot.id}] 600,40 320×200`])
    expect(nodesOf(reduceAll([shot, move]))).toEqual([`${shot.id} shot [${shot.id}] 600,40 null×null`])
  })

  it('names a node, clears the name with an empty or null name, keeps it across a rerun, and a shorter chain restores it', () => {
    const shot = record('shot.render')
    const rename = record('canvas.node_rename', { params: { node: shot.id, name: '  Harbor\n at dawn ' } })
    const rerun = record('shot.render', { based_on: shot.id })
    const unknown = record('canvas.node_rename', { params: { node: 'gone', name: 'x' } })
    const pending = record('canvas.node_rename', { params: { node: shot.id, name: 'Later' }, status: 'pending' })
    const named = reduceAll([shot, rename, rerun, unknown, pending])
    expect(named.nodes[brandString<NodeId>(shot.id)]).toMatchObject({ name: 'Harbor at dawn', versions: [shot.id, rerun.id] })
    for (const name of ['', '  ', null]) {
      const cleared = reducer.reduce(named, record('canvas.node_rename', { params: { node: shot.id, name } }))
      expect(cleared.nodes[brandString<NodeId>(shot.id)]?.name).toBeNull()
    }
    expect(reduceAll([shot]).nodes[brandString<NodeId>(shot.id)]?.name).toBeNull()
  })

  it('gives no name to a node of a kind whose maker names a rename operation', () => {
    const placed = record('timeline.place', { params: { timeline: 't1' } })
    const rename = record('canvas.node_rename', { params: { node: placed.id, name: 'Rough cut' } })
    const clear = record('canvas.node_rename', { params: { node: placed.id, name: null } })
    expect(reduceAll([placed, rename, clear]).nodes[brandString<NodeId>(placed.id)]).toMatchObject({ kind: 'timeline', name: null })
    expect(reduceAll([placed, rename]).nodes[brandString<NodeId>(placed.id)]?.name).toBeNull()
  })

  it('renames a node for a rename record based on its version, without a version', () => {
    const shot = record('shot.render')
    const rename = record('canvas.node_rename', { based_on: shot.id, params: { node: shot.id, name: 'Harbor' } })
    expect(reduceAll([shot, rename]).nodes[brandString<NodeId>(shot.id)]).toMatchObject({ name: 'Harbor', versions: [shot.id] })
  })

  it('skips the rows that a moved or resized node covers', () => {
    const first = record('shot.render')
    const grow = record('canvas.node_position', { params: { node: first.id, height: ROW + 30 } })
    const second = record('shot.render')
    const nodes = nodesOf(reduceAll([first, grow, second]))
    expect(nodes[1]).toBe(`${second.id} shot [${second.id}] ${String(2 * COLUMN)},${String(2 * ROW)} null×null`)
  })

  it('places a node of a maker that declares a size clear of the declared box of each unsized node', () => {
    const slice = reduceAll([record('timeline.place'), record('timeline.place'), ...Array.from({ length: 7 }, () => record('character.create'))])
    // Each node's box with the caption: a timeline's declared frame, and one cell for a node of an undeclared kind.
    const boxes = Object.values(slice.nodes).map(({ kind, position: at }) =>
      ({ kind, x: at.x, y: at.y, width: kind === 'timeline' ? 640 : COLUMN, height: kind === 'timeline' ? 390 + 20 : ROW }))
    const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1)
      .filter(b => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height))
    expect(boxes.filter(box => box.kind === 'timeline').map(box => `${String(box.x)},${String(box.y)}`)).toEqual([`${String(3 * COLUMN)},0`, `${String(3 * COLUMN)},${String(3 * ROW)}`])
    expect(overlaps).toEqual([])
  })

  it('continues a full column of six rows in a sub-column three columns to the right', () => {
    const nodes = nodesOf(reduceAll(Array.from({ length: 7 }, () => record('shot.render'))))
    expect(nodes[5]).toMatch(new RegExp(` ${String(2 * COLUMN)},${String(5 * ROW)} `, 'u'))
    expect(nodes[6]).toMatch(new RegExp(` ${String(5 * COLUMN)},0 `, 'u'))
  })

  it('ignores records of other operations', () => {
    const slice = reduceAll([record('shot.render')])
    expect(reducer.reduce(slice, record('timeline.create'))).toBe(slice)
    expect(reducer.reduce(slice, { ...record('proj.request'), operation: null })).toBe(slice)
  })

  it('lists every node with its kind, name, versions, current version and position in the agent summary', () => {
    const first = record('shot.render')
    const rerun = record('shot.render', { based_on: first.id })
    const slice = reduceAll([first, rerun])
    expect(reducer.agentSummary?.(slice, { url: id => id }, {} as never, 's1' as never)).toEqual({
      canvas: [{ node: first.id, kind: 'shot', name: null, versions: [first.id, rerun.id], current: rerun.id, x: 2 * COLUMN, y: 0, width: null, height: null }],
    })
  })
})
