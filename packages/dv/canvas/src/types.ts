/**
 * Types of the Canvas component: the node list of a project's state slice, the registrations through which producers
 * name the operations that make nodes, and the slice declaration that adds `canvas` to the project state of
 * `@dv/project`.
 *
 * The slice fields use snake_case where they have more than one word, because the project state goes to the browser
 * views and the agent.
 *
 * @module @dv/canvas/types
 */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { AssetId, RecordId, RecordStatus } from '@dv/project/types'

/**
 * The ID of a canvas node: the ID of the record that created the node. A record that places several assets creates one
 * node per asset; the second and later ones take the record ID with `.2`, `.3`, and so on.
 */
export type NodeId = Branded<'DvCanvasNodeId'>

/**
 * Where a node sits and how large its frame is, in canvas units with y growing downward: `x` and `y` are the top-left
 * corner of the node, the top of its caption; `width` and `height` are the frame below the caption, null for the
 * default size of the node's type in the browser.
 */
export interface NodePosition {
  x: number
  y: number
  width: number | null
  height: number | null
}

/** One node of the canvas: what the browser draws as one card. */
export interface CanvasNode {
  /** The node type key that the browser draws the node with, such as `shot` or `asset`. */
  kind: string
  /** The name the user gave the node; null shows the title that the node type computes. */
  name: string | null
  /** The records the node holds, oldest first. A failed record is a version too. */
  versions: RecordId[]
  /**
   * The current version: the version whose output a timeline should use for the node. It is the newest finished
   * version, unless a `canvas.node_current` record made later chose another; null while no version has finished.
   */
  current: RecordId | null
  /**
   * The version the card shows: the newest version in any status, so a running or failed rerun shows its state, unless
   * a `canvas.node_current` record made later chose another.
   */
  shown: RecordId
  /** The placed asset of a node that a placement made. */
  asset?: AssetId
  position: NodePosition
}

/** The Canvas component's slice. */
export interface CanvasState {
  nodes: Record<NodeId, CanvasNode>
  /** The node IDs in creation order. */
  order: NodeId[]
  /** The node that holds each asset: the placed asset of a placement node, and the outputs of every version of a node. */
  assets: Record<AssetId, NodeId>
}

/**
 * Operations whose records make nodes of one kind: a record of one of them that is no version of an existing node
 * (rule 2 of the reducer) creates a node in the first free row of `column`.
 */
export interface NodeMaker {
  operations: readonly string[]
  /** The node type key of the nodes, shared with the browser's node type. */
  kind: string
  /** The layout column of new nodes, from 0 at the left. */
  column: number
  /**
   * The default frame size of the nodes, in canvas units, which the browser's node type of `kind` also draws. The free
   * row of a new node keeps clear of it; absent means one layout cell.
   */
  size?: { width: number; height: number }
  /** Whether a record of the operations makes a node; absent means every record does. */
  makes?(record: { params: Record<string, unknown>; status: RecordStatus }): boolean
  /**
   * Whether the nodes of `kind` are blank: the first record based on such a node becomes its next version whatever
   * maker names that record's operation, and the node takes that maker's kind, so a blank node that an image generation
   * fills becomes an image node. Absent means false.
   */
  blank?: boolean
  /**
   * Whether `canvas.node_current` may make another finished version of the nodes current, for a kind whose versions
   * are takes of one result, such as the renders of a shot. Only a record of an operation that a maker of the kind
   * names becomes a version of such a node. Absent means the choice is refused, so the newest finished version stays
   * current, and any record based on a version of the node becomes a version.
   */
  chooseCurrent?: boolean
  /**
   * The operation that renames the item that a node of this kind shows, such as `timeline.rename` for a timeline. A
   * node of such a kind has no name of its own, so its card always shows the item's name: `canvas.node_rename` refuses
   * a name for it and names this operation, and the reducer leaves the node's name null.
   */
  renameOperation?: string
}

/**
 * The operation that puts assets on the canvas: a finished `place` record makes one node of `kind` per input asset that
 * no node holds yet. `canvas.node_remove` takes such a node off the canvas, as any other node.
 */
export interface AssetPlacement {
  place: string
  kind: string
  column: number
}

declare module '@dv/project/types' {
  interface ComponentStates {
    /** The nodes of the canvas (Canvas). */
    canvas: CanvasState
  }
}
