/**
 * The reducer of the `canvas` slice. It reads every record of the chain, oldest first, and applies the first rule that
 * matches:
 * 1. a record whose `based_on` is a version of node N becomes the newest version of N, unless its operation is one of
 *    the canvas's own (`canvas.node_position`, `canvas.node_remove`, `canvas.node_rename`, `canvas.node_current`), a
 *    placement's, or a maker's of another kind, or N's kind sets {@link NodeMaker.chooseCurrent} and no maker of that
 *    kind names the operation; it becomes the version N's card shows, and a finished one becomes N's current version.
 *    When N's kind is a blank maker's ({@link NodeMaker.blank}), any record based on it joins, the record replaces the
 *    blank version, so a filled node starts at one version and has no current version until the record finishes, and
 *    N takes the kind of the record's maker; a record based on the record that created N still finds N after that
 *    record left N's versions;
 * 2. a record of an operation that a {@link NodeMaker} names creates a node of its kind in the first free row of its
 *    column (a full column continues in a sub-column), with the default size, clear of the default size of each node
 *    whose maker declares one; the record is the node's current version once it has finished;
 * 3. a finished `place` record of an {@link AssetPlacement} creates a node for each input asset that no node holds, with
 *    the record as its current version;
 * 4. a finished `canvas.node_remove` record deletes the nodes that its params name;
 * 5. a finished `canvas.node_position` record sets the fields of the node's position that its params give;
 * 6. a finished `canvas.node_rename` record sets the node's name, and an empty or null name clears it; a node of a kind
 *    whose maker names a rename operation ({@link NodeMaker.renameOperation}) takes no name;
 * 7. a finished `canvas.node_current` record makes the version its params name the node's current version and the
 *    version its card shows;
 * 8. every other record leaves the slice as it is.
 * Rules 1 and 2 take records in any status, so a running or failed version shows its state. The current version is
 * therefore whichever came later in the chain: the newest finished version, or the version a `canvas.node_current`
 * record chose, which the operation refuses while a version renders. `assets` maps the placed asset of a placement node
 * and the outputs of every version of a node to the node. The slice follows the records of the chain, so
 * an undo of a move, a resize or a choice of the current version restores the earlier one, and an undo of a removal
 * restores the node with its name, versions and position.
 *
 * @module @dv/canvas/reducer
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AssetId, ProjectRecord, RecordId, Reducer } from '@dv/project'
import type { AssetPlacement, CanvasNode, CanvasState, NodeId, NodeMaker, NodePosition } from './types.ts'

/** The operation that moves or resizes a node. */
export const NODE_POSITION = 'canvas.node_position'
/** The operation that removes nodes from the canvas. */
export const NODE_REMOVE = 'canvas.node_remove'
/** The operation that names a node. */
export const NODE_RENAME = 'canvas.node_rename'
/** The operation that makes one version of a node its current version. */
export const NODE_CURRENT = 'canvas.node_current'
/** The canvas's own operations, which change nodes and never become a version of one. */
const CANVAS_OPERATIONS: ReadonlySet<string> = new Set([NODE_POSITION, NODE_REMOVE, NODE_RENAME, NODE_CURRENT])
/** The longest node name, in characters. */
export const NAME_MAX = 80

/**
 * The name that a `canvas.node_rename` param gives: trimmed, with each line break and the spaces around it as one space.
 * @param value - the `name` param.
 * @returns the name, or null for a null or empty name, which clears it.
 */
export function nodeName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.replace(/\s*[\r\n]+\s*/gu, ' ').trim() : ''
  return name === '' ? null : name
}

/** The width of a layout column, in canvas units. */
export const COLUMN = 240
/** The height of a layout row, in canvas units. */
export const ROW = 200
/** The rows of one layout column before new nodes continue in the next sub-column. */
const ROWS = 6
/** How far right a column's next sub-column sits, in columns; a sub-column cell that a wider node covers stays skipped. */
const COLUMN_STRIDE = 3
/** The height of the caption above a node's frame, in canvas units. */
const CAPTION = 20

/**
 * The registrations that the reducer reads: the makers and placements by operation, and by kind whether it is blank, its
 * rename operation and its declared size.
 */
export interface CanvasRegistrations {
  maker(operation: string): NodeMaker | undefined
  placement(operation: string): AssetPlacement | undefined
  /** Whether a maker with `blank` makes nodes of the kind. */
  blank(kind: string): boolean
  /** The operation that renames what the nodes of a kind show ({@link NodeMaker.renameOperation}), or undefined. */
  renameOperation(kind: string): string | undefined
  /** The `size` that a maker of `kind` declares, or undefined. */
  size(kind: string): NodeMaker['size']
  /** Whether a maker of `kind` sets {@link NodeMaker.chooseCurrent}. */
  choosesCurrent(kind: string): boolean
}

/**
 * The first cell of a column where a new node's box overlaps no node's box: its six rows, then the rows of each
 * sub-column three columns further right. An unsized node's box is the size that its kind's maker declares, or one
 * cell at its corner, because only the browser knows the default size of other types.
 * @param slice - the slice.
 * @param of - the column and the kind of the new node, from its maker or placement.
 * @param registered - the registrations, for the declared sizes.
 * @returns the position of a new node, with the default size.
 */
function freeRow(slice: CanvasState, of: { column: number; kind: string }, registered: CanvasRegistrations): NodePosition {
  // A node's box in canvas units: its frame plus the caption above it.
  const box = (kind: string, width: number | null, height: number | null): { width: number; height: number } => {
    const size = registered.size(kind)
    return {
      width: width ?? size?.width ?? COLUMN,
      height: height === null ? (size === undefined ? ROW : size.height + CAPTION) : height + CAPTION,
    }
  }
  const boxes = Object.values(slice.nodes).map(({ kind, position: at }) => ({ x: at.x, y: at.y, ...box(kind, at.width, at.height) }))
  const own = box(of.kind, null, null)
  const covered = (x: number, y: number): boolean =>
    boxes.some(each => each.x < x + own.width && x < each.x + each.width && each.y < y + own.height && y < each.y + each.height)
  // A full column continues in a sub-column further right, so a long list forms a block that fits the screen.
  for (let x = of.column * COLUMN; ; x += COLUMN_STRIDE * COLUMN) {
    for (let y = 0; y < ROWS * ROW; y += ROW) if (!covered(x, y)) return { x, y, width: null, height: null }
  }
}

/**
 * @param slice - the slice.
 * @param record - a record.
 * @returns the node that has the record as a version or that the record created, or undefined.
 */
function nodeOfVersion(slice: CanvasState, record: RecordId): NodeId | undefined {
  // A filled blank node no longer lists the record that created it, whose ID is the node's.
  return slice.order.find(id => slice.nodes[id]?.versions.includes(record) === true || id === brandString<NodeId>(record))
}

/**
 * @param assets - the asset map.
 * @param node - a node.
 * @returns the map without the assets that the node shows.
 */
function withoutNode(assets: CanvasState['assets'], node: NodeId): CanvasState['assets'] {
  return Object.fromEntries(Object.entries(assets).filter(([, shown]) => shown !== node))
}

/**
 * @param assets - the asset map.
 * @param node - a node.
 * @param held - assets of a version of the node.
 * @returns the map with the assets mapped to the node.
 */
function holding(assets: CanvasState['assets'], node: NodeId, held: readonly AssetId[]): CanvasState['assets'] {
  const next = { ...assets }
  for (const asset of held) next[asset] = node
  return next
}

/** @returns the slice with one more node. */
function added(slice: CanvasState, id: NodeId, node: CanvasNode, held: readonly AssetId[]): CanvasState {
  return { nodes: { ...slice.nodes, [id]: node }, order: [...slice.order, id], assets: holding(slice.assets, id, held) }
}

/** @returns the assets of a record's inputs. */
function inputAssets(record: ProjectRecord): AssetId[] {
  return record.inputs.flatMap(input => input.resolved_asset === null ? [] : [input.resolved_asset])
}

/**
 * Rule 3: one node per input asset that no node holds; the first takes the record ID.
 * @returns the slice after the record.
 */
function place(slice: CanvasState, record: ProjectRecord, placement: AssetPlacement, registered: CanvasRegistrations): CanvasState {
  let next = slice
  for (const asset of new Set(inputAssets(record))) {
    if (next.assets[asset] !== undefined) continue
    const count = next.order.filter(id => String(id) === record.id || id.startsWith(`${record.id}.`)).length
    const id = brandString<NodeId>(count === 0 ? record.id : `${record.id}.${String(count + 1)}`)
    const at = freeRow(next, placement, registered)
    const node: CanvasNode = {
      kind: placement.kind, name: null, versions: [record.id], current: record.id, shown: record.id, asset, position: at,
    }
    next = added(next, id, node, [asset])
  }
  return next
}

/**
 * Rule 4: delete the nodes that the params name, with the assets they show.
 * @returns the slice after the record.
 */
function remove(slice: CanvasState, record: ProjectRecord): CanvasState {
  const removed = new Set(record.params['nodes'] as NodeId[])
  let assets = slice.assets
  for (const id of removed) assets = withoutNode(assets, id)
  const nodes = Object.fromEntries(Object.entries(slice.nodes).filter(([id]) => !removed.has(id as NodeId))) as CanvasState['nodes']
  return { nodes, order: slice.order.filter(id => !removed.has(id)), assets }
}

/**
 * Rule 5: set the position fields that the params give, of a node the slice has.
 * @returns the slice after the record.
 */
function position(slice: CanvasState, record: ProjectRecord): CanvasState {
  const id = brandString<NodeId>(String(record.params['node']))
  const node = slice.nodes[id]
  if (node === undefined) return slice
  const at = { ...node.position }
  for (const field of ['x', 'y', 'width', 'height'] as const) {
    const value = record.params[field]
    if (typeof value === 'number') at[field] = value
  }
  return { ...slice, nodes: { ...slice.nodes, [id]: { ...node, position: at } } }
}

/**
 * Rule 6: set the name of a node the slice has, unless the node's kind takes no name.
 * @returns the slice after the record.
 */
function rename(slice: CanvasState, record: ProjectRecord, registered: CanvasRegistrations): CanvasState {
  const id = brandString<NodeId>(String(record.params['node']))
  const node = slice.nodes[id]
  const name = nodeName(record.params['name'])
  if (node === undefined || (name !== null && registered.renameOperation(node.kind) !== undefined)) return slice
  return { ...slice, nodes: { ...slice.nodes, [id]: { ...node, name } } }
}

/**
 * Rule 7: make one version of a node the slice has its current version and the version its card shows.
 * @returns the slice after the record.
 */
function choose(slice: CanvasState, record: ProjectRecord): CanvasState {
  const id = brandString<NodeId>(String(record.params['node']))
  const node = slice.nodes[id]
  const version = brandString<RecordId>(String(record.params['version']))
  if (node === undefined || !node.versions.includes(version)) return slice
  return { ...slice, nodes: { ...slice.nodes, [id]: { ...node, current: version, shown: version } } }
}

/**
 * The `canvas` reducer.
 * @param registered - the makers, placements and declared sizes, read at every record.
 * @returns the reducer.
 */
export function canvasReducer(registered: CanvasRegistrations): Reducer<'canvas'> {
  return {
    initial: () => ({ nodes: {}, order: [], assets: {} }),
    reduce(slice, record) {
      const operation = record.operation ?? ''
      const maker = registered.maker(operation)
      const placement = registered.placement(operation)
      const versioned = !CANVAS_OPERATIONS.has(operation) && placement === undefined
      const base = versioned && record.based_on !== null ? nodeOfVersion(slice, record.based_on) : undefined
      const node = base === undefined ? undefined : slice.nodes[base]
      // The versions of a kind that chooses its current version are takes of one result, which only its makers render;
      // any record based on a blank node fills it.
      const blank = node !== undefined && registered.blank(node.kind)
      const joins = node !== undefined
        && (blank || (maker === undefined ? !registered.choosesCurrent(node.kind) : maker.kind === node.kind))
      if (base !== undefined && node !== undefined && joins) {
        // A record that fills a blank node takes the place of the blank version, which is no current version either.
        const versions = blank ? [record.id] : [...node.versions, record.id]
        const current = record.status === 'done' ? record.id : blank ? null : node.current
        const kind = maker === undefined ? node.kind : maker.kind
        const nodes = { ...slice.nodes, [base]: { ...node, kind, versions, current, shown: record.id } }
        return { ...slice, nodes, assets: holding(slice.assets, base, record.outputs) }
      }
      if (maker !== undefined && maker.makes?.(record) !== false) {
        const made: CanvasNode = {
          kind: maker.kind, name: null, versions: [record.id], current: record.status === 'done' ? record.id : null, shown: record.id,
          position: freeRow(slice, maker, registered),
        }
        return added(slice, brandString<NodeId>(record.id), made, record.outputs)
      }
      if (record.status !== 'done') return slice
      if (placement !== undefined) return place(slice, record, placement, registered)
      if (operation === NODE_REMOVE) return remove(slice, record)
      if (operation === NODE_RENAME) return rename(slice, record, registered)
      if (operation === NODE_CURRENT) return choose(slice, record)
      return operation === NODE_POSITION ? position(slice, record) : slice
    },
    agentSummary: slice => ({
      canvas: slice.order.flatMap((id) => {
        const node = slice.nodes[id]
        /* v8 ignore next -- every ID of the order names a node of the slice. */
        if (node === undefined) return []
        const { x, y, width, height } = node.position
        return [{ node: id, kind: node.kind, name: node.name, versions: node.versions, current: node.current, x, y, width, height }]
      }),
    }),
  }
}
