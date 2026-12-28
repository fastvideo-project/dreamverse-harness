/**
 * The History rows of the canvas's own operations. A `canvas.node_position` record reads 移动节点 / Moved “{title}” for
 * a move and 调整大小 / Resized “{title}” for a resize, where the title is the one the node's card shows now. A
 * `canvas.node_remove` record reads 从画布移除「{title}」 / Removed “{title}”, where the title is the one the node's
 * card showed before the removal, drawn from the node that the record's report keeps. A `canvas.node_rename` record
 * reads 重命名为「{name}」 / Renamed to “{name}”, where a cleared name reads as the title that the node's type computes.
 * A `canvas.node_current` record reads 「{title}」设为第 {n} 版 / Set version {n} of “{title}” as current, where {n} is the
 * chosen version's place among the node's versions, from 1. Selecting a row opens the node on the canvas.
 *
 * @module @dv/ui-canvas/history-row
 */
import type { HistoryRow } from '@dv/ui-history/contract'
import type { DvLanguage } from '@dv/ui-kit/locale.ts'
import type { Registry } from '@dv/ui-kit/registries.ts'
import type { ProjectRecord, WireCanvasNode, WireOperation, WireState } from '@dv/ui-kit/types.ts'
import type { NodeType } from './contract/index.ts'
import { nodeTitle, withNames } from './graph.ts'
import { en, zh } from './locales.ts'

/** The operations whose records the rows name. */
const NODE_POSITION = 'canvas.node_position'
const NODE_REMOVE = 'canvas.node_remove'
const NODE_RENAME = 'canvas.node_rename'
const NODE_CURRENT = 'canvas.node_current'

/** @returns the node that a position record names, from its params. */
function nodeOf(step: ProjectRecord): string {
  return String(step.params['node'])
}

/**
 * The title that the card of the node a record names shows now, or the node ID without a state or a drawn node.
 * @param step - a record that names a node in its `node` param.
 * @param context - the state and the operations that the row is labeled against.
 * @param nodeTypes - the registered node types.
 * @param language - the language of the title.
 * @returns the title.
 */
function titleOf(
  step: ProjectRecord, { state, operations }: { state: WireState | null; operations: readonly WireOperation[] },
  nodeTypes: Registry<NodeType>, language: DvLanguage,
): string {
  return state === null ? nodeOf(step) : nodeTitle(state, operations, language, nodeTypes.getSnapshot(), nodeOf(step)) ?? nodeOf(step)
}

/**
 * @param nodeTypes - the registered node types, read when a row is labeled.
 * @returns the History row.
 */
export function positionRow(nodeTypes: Registry<NodeType>): HistoryRow {
  return {
    match: NODE_POSITION,
    subject: () => null,
    label(step, context) {
      const resized = step.params['width'] !== undefined || step.params['height'] !== undefined
      const key = resized ? 'history.resized' : 'history.moved'
      // A History row is a pair of texts, so it takes both dictionaries; the Chinese copy names no title.
      return [zh[key], en[key].replace('{title}', titleOf(step, context, nodeTypes, 'en'))]
    },
    focus: step => ({ view: 'canvas', target: { record: nodeOf(step) } }),
  }
}

/**
 * The History row of `canvas.node_remove`, titled by the nodes that the record's report keeps.
 * @param nodeTypes - the registered node types, read when a row is labeled.
 * @returns the row.
 */
export function removeRow(nodeTypes: Registry<NodeType>): HistoryRow {
  // The precondition of `canvas.node_remove` refuses a call that names no node.
  const removedOf = (step: ProjectRecord): [string, ...string[]] => step.params['nodes'] as [string, ...string[]]
  return {
    match: NODE_REMOVE,
    subject: () => null,
    label(step, { state, operations }) {
      const kept = (step.report?.['removed'] ?? {}) as Record<string, WireCanvasNode>
      // The removed nodes are titled alone, over the current records, which still hold their versions.
      const before: WireState | null = state === null ? null : {
        ...state, components: { ...state.components, canvas: { nodes: kept, order: Object.keys(kept), assets: {} } },
      }
      const titleIn = (language: DvLanguage): string => {
        const titles = before === null
          ? []
          : Object.keys(kept).flatMap(id => nodeTitle(before, operations, language, nodeTypes.getSnapshot(), id) ?? [])
        return titles.length === 0 ? removedOf(step).join(', ') : titles.join(', ')
      }
      return [zh['history.removed'].replace('{title}', titleIn('zh')), en['history.removed'].replace('{title}', titleIn('en'))]
    },
    focus: () => ({ view: 'canvas', target: {} }),
  }
}

/**
 * The History row of `canvas.node_rename` records, which names the node's new name.
 * @param nodeTypes - the registered node types, read when a row is labeled.
 * @returns the row.
 */
export function renameRow(nodeTypes: Registry<NodeType>): HistoryRow {
  return {
    match: NODE_RENAME,
    subject: () => null,
    label(step, { state, operations }) {
      const param = step.params['name']
      // The name as the `canvas.node_rename` reducer of `@dv/canvas` stores it: trimmed, with each line break as a space.
      const given = typeof param === 'string' ? param.replace(/\s*[\r\n]+\s*/gu, ' ').trim() : ''
      // A cleared name reads as the title the node's type computes, which the card shows after the record.
      const nameIn = (language: DvLanguage): string => {
        if (given !== '') return given
        if (state === null) return nodeOf(step)
        const cleared = withNames(state, { [nodeOf(step)]: null })
        return nodeTitle(cleared, operations, language, nodeTypes.getSnapshot(), nodeOf(step)) ?? nodeOf(step)
      }
      return [zh['history.renamed'].replace('{name}', nameIn('zh')), en['history.renamed'].replace('{name}', nameIn('en'))]
    },
    focus: step => ({ view: 'canvas', target: { record: nodeOf(step) } }),
  }
}

/**
 * The History row of `canvas.node_current` records, which names the node and the place of the chosen version.
 * @param nodeTypes - the registered node types, read when a row is labeled.
 * @returns the row.
 */
export function currentRow(nodeTypes: Registry<NodeType>): HistoryRow {
  return {
    match: NODE_CURRENT,
    subject: () => null,
    label(step, context) {
      const version = String(step.params['version'])
      const place = context.state?.components.canvas.nodes[nodeOf(step)]?.versions.indexOf(version) ?? -1
      // A version that left the node, such as after an undo, reads as its record ID.
      const n = place < 0 ? version : String(place + 1)
      // One pass fills both placeholders, so a title holding `{n}` or a `$` pattern reads as typed.
      const labelIn = (dictionary: typeof zh | typeof en, language: DvLanguage): string => {
        const title = titleOf(step, context, nodeTypes, language)
        return dictionary['history.current'].replace(/\{title\}|\{n\}/gu, placeholder => placeholder === '{n}' ? n : title)
      }
      return [labelIn(zh, 'zh'), labelIn(en, 'en')]
    },
    focus: step => ({ view: 'canvas', target: { record: nodeOf(step) } }),
  }
}
