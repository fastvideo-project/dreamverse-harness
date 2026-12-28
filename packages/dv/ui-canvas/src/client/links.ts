/**
 * Links that the user draws between canvas nodes: what a node offers as an input, which input roles of a node's
 * `NodeType.linkOperation` it can fill, and the staged links that still apply. A link stages one input for the next
 * call of its target; it writes nothing until the target's editor sends that call, whose record then draws the edge. A
 * link names its source node, not a reference, so the input is what the source offers when the target's editor reads
 * it: an empty node fills its links once it is filled.
 */
import { formatInputSyntax } from '@dv/project/grammar'
import type { VersionKind } from '@dv/ui-kit/registries.ts'
import type { WireOperation, WireState } from '@dv/ui-kit/types.ts'
import type { LinkSource } from './contract/index.ts'
import type { CanvasNode } from './graph.ts'

/** One staged link: an input of role `role` of `to`'s next call that `from` fills, staged while `to` showed version `record`. */
export interface StagedLink {
  from: string
  to: string
  role: string
  record: string
}

/** One declared input of an operation. */
type InputSpec = WireOperation['inputs'][string]

/**
 * What a node offers through a link: the asset that its `TypeEntry.ref` names, the newest version of the item of a
 * reference kind that a version kind reads, else every asset of the node that the state holds, in the node's order,
 * such as a take's video and then its last still; a node with none of these whose entry declares `emptyMedia` offers
 * nothing yet of that type.
 * @param node - the node.
 * @param state - the project state.
 * @param kinds - the registered version kinds.
 * @returns the source, or null for a node that offers nothing and is not empty.
 */
export function linkSourceOf(node: CanvasNode, state: WireState, kinds: readonly VersionKind[]): LinkSource | null {
  const offer = (asset: string): Array<{ ref: string; media: string }> => {
    const mime = state.assets.find(each => each.id === asset)?.mime
    return mime === undefined ? [] : [{ ref: asset, media: mime.split('/')[0] ?? '' }]
  }
  let offers: Array<{ ref: string; media: string }>
  if (node.ref !== undefined && node.ref.kind === 'asset') offers = offer(node.ref.id)
  else if (node.ref !== undefined) {
    const ref = node.ref
    const latest = kinds.find(kind => kind.kind === ref.kind)?.latest(state).find(item => item.id === ref.id)
    offers = latest === undefined ? [] : [{ ref: formatInputSyntax({ id: latest.id, version: latest.version }), media: 'version' }]
  } else offers = node.assets.flatMap(offer)
  if (offers.length > 0) return { offers, empty: null }
  return node.emptyMedia === undefined ? null : { offers: [], empty: node.emptyMedia }
}

/**
 * @param spec - a declared input.
 * @param media - a media type, or `version`.
 * @returns whether something of that type fills the input: a version an input that takes versions, an asset an input of
 *   its media type or of any type.
 */
function fills(spec: InputSpec, media: string): boolean {
  return media === 'version' ? spec.versioned === true : spec.type === 'any' || spec.type === media
}

/**
 * The input roles of an operation, in declared order, each with whether the source can fill it: with one of its offers,
 * or, for an empty node, with what will fill it.
 * @param operation - the operation.
 * @param source - the source.
 * @returns the roles.
 */
export function linkRoles(operation: WireOperation, source: LinkSource): Array<{ role: string; fits: boolean }> {
  return Object.entries(operation.inputs).map(([role, spec]) => ({
    role, fits: source.offers.some(offer => fills(spec, offer.media)) || (source.empty !== null && fills(spec, source.empty)),
  }))
}

/**
 * The reference that a source gives one role: its first offer that fills the role.
 * @param operation - the operation that declares the role.
 * @param role - the role.
 * @param source - the source.
 * @returns the reference text, or null while the source has nothing that fills the role, such as an empty node.
 */
export function offerFor(operation: WireOperation, role: string, source: LinkSource): string | null {
  const spec = operation.inputs[role]
  return spec === undefined ? null : source.offers.find(offer => fills(spec, offer.media))?.ref ?? null
}

/**
 * Stage a link: a role that takes one input keeps only the newest link, and a link from the same node to the same role
 * replaces the earlier one.
 * @param links - the staged links.
 * @param link - the new link.
 * @param many - whether the role takes several inputs.
 * @returns the staged links.
 */
export function stageLink(links: readonly StagedLink[], link: StagedLink, many: boolean): StagedLink[] {
  const kept = links.filter(each => each.to !== link.to || each.role !== link.role || (many && each.from !== link.from))
  return [...kept, link]
}

/**
 * The staged links that still apply: both nodes are on the canvas and the target still shows the version it showed
 * when the link was staged, so a new version of the target, such as the one its editor's send makes, drops them.
 * @param links - the staged links.
 * @param nodes - the drawn nodes.
 * @returns the links that apply, in staging order.
 */
export function liveLinks(links: readonly StagedLink[], nodes: readonly CanvasNode[]): StagedLink[] {
  const shown = new Map(nodes.map(node => [node.id, node.record.id]))
  return links.filter(link => shown.has(link.from) && shown.get(link.to) === link.record)
}
