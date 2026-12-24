/**
 * Lightweight ComfyUI UI-format (`{ nodes, links }`) to API-format (`POST /prompt`) converter using `/object_info`.
 * Supports standard widgets, `control_after_generate`, upload button sentinels, V3 dynamic combos, autogrow links,
 * muted/bypassed nodes, KJNodes named links, Reroute/Note/PrimitiveNode pass-throughs, and recursive `definitions.subgraphs` flattening.
 */
import type { ComfyGraph, ComfyGraphNode, NodeInputTarget } from './types.ts'

/** An input explicitly exposed on a ComfyUI App Mode (`extra.linearData`) or top-level subgraph interface. */
export interface UiExposedInput {
  /** Input/widget name (e.g. "prompt", "seed", "width"). */
  name: string
  /** Optional human-readable label (e.g. "positive_prompt"). */
  label?: string
  /** Optional declared ComfyUI input type (e.g. "STRING", "INT"). */
  type?: string
  /** All flattened API `{ node, input }` targets fed by this exposed input. */
  targets: NodeInputTarget[]
}

/** Structural hints preserved from ComfyUI UI workflows (App Mode `extra.linearData` & top-level subgraphs). */
export interface UiConversionHints {
  /** Tier 1: Explicit output node IDs declared in `extra.linearData.outputs`. */
  linearOutputs: string[]
  /** Tier 1: Explicit exposed widget inputs declared in `extra.linearData.inputs`. */
  linearInputs: UiExposedInput[]
  /** Tier 2: Top-level subgraph exposed inputs with all fanned-out flattened targets. */
  subgraphInputs: UiExposedInput[]
}

interface UiInputSlot {
  name: string
  label?: string
  type?: string
  link?: number | null
  widget?: { name?: string }
}

interface UiOutputSlot {
  name?: string
  type?: string
  links?: number[] | null
}

interface UiNode {
  id: number | string
  type: string
  title?: string
  mode?: number
  inputs?: UiInputSlot[]
  outputs?: UiOutputSlot[]
  widgets_values?: unknown[] | Record<string, unknown>
  widgets_values_named?: Record<string, unknown>
}

interface UiLink {
  originId: number | string
  originSlot: number
  type: string
}

interface UiSubgraphPort {
  id?: string
  name: string
  label?: string
  type?: string
  linkIds?: number[]
}

interface UiSubgraphDef {
  id: string
  inputNode?: { id: number | string }
  outputNode?: { id: number | string }
  inputs?: UiSubgraphPort[]
  outputs?: UiSubgraphPort[]
  nodes?: UiNode[]
  links?: unknown[]
}

interface UiWorkflow {
  nodes: UiNode[]
  links: unknown[]
  definitions?: { subgraphs?: UiSubgraphDef[] }
  extra?: Record<string, unknown>
}

type ResolvedSource =
  | { kind: 'link'; node: string; slot: number }
  | { kind: 'value'; value: unknown; port?: UiExposedInput }

const SKIP_TYPES = new Set([
  'Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode', 'SetNode', 'GetNode', 'Fast Groups Bypasser (rgthree)',
])
const CONTROL_AFTER_GENERATE_VALUES = new Set(['fixed', 'increment', 'decrement', 'randomize'])
const UPLOAD_SENTINELS = new Set(['image', 'audio', 'video'])
const WIDGET_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COLOR', 'COMBO', 'COMFY_DYNAMICCOMBO_V3'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Return true when a parsed JSON value is a ComfyUI UI-format workflow (`{ nodes: [...], links: [...] }`). */
export function isUiWorkflow(value: unknown): value is UiWorkflow {
  return isRecord(value) && Array.isArray(value['nodes']) && Array.isArray(value['links'])
}

function normalizeLinks(rawLinks: unknown[] | undefined): Map<number, UiLink> {
  const map = new Map<number, UiLink>()
  for (const item of rawLinks ?? []) {
    if (Array.isArray(item) && item.length >= 5) {
      map.set(Number(item[0]), {
        originId: item[1] as number | string,
        originSlot: Number(item[2]),
        type: typeof item[5] === 'string' ? item[5] : '*',
      })
    } else if (isRecord(item) && item['id'] !== undefined) {
      map.set(Number(item['id']), {
        originId: item['origin_id'] as number | string,
        originSlot: Number(item['origin_slot']),
        type: typeof item['type'] === 'string' ? item['type'] : '*',
      })
    }
  }
  return map
}

function orderedInputs(
  section: Record<string, unknown> | undefined,
  order: readonly string[] | undefined,
): Array<[string, unknown]> {
  if (!section) return []
  const keys = order !== undefined && order.length > 0
    ? [...order.filter(k => Object.hasOwn(section, k)), ...Object.keys(section).filter(k => !order.includes(k))]
    : Object.keys(section)
  return keys.map(k => [k, section[k]])
}

interface WidgetReadState {
  positional: readonly unknown[]
  cursor: number
  named?: Record<string, unknown> | undefined
}

function widgetState(node: UiNode): WidgetReadState {
  return {
    positional: Array.isArray(node.widgets_values) ? node.widgets_values : [],
    cursor: 0,
    named: node.widgets_values_named ?? (isRecord(node.widgets_values) ? node.widgets_values : undefined),
  }
}

function readWidgetInputs(
  inputsSpec: Record<string, unknown>,
  inputOrder: { required?: readonly string[]; optional?: readonly string[] } | undefined,
  state: WidgetReadState,
  linkedNames: ReadonlySet<string>,
  prefix: string,
  out: Record<string, unknown>,
): void {
  const required = isRecord(inputsSpec['required']) ? inputsSpec['required'] : undefined
  const optional = isRecord(inputsSpec['optional']) ? inputsSpec['optional'] : undefined
  const entries = [
    ...orderedInputs(required, inputOrder?.required),
    ...orderedInputs(optional, inputOrder?.optional),
  ]

  for (const [rawName, def] of entries) {
    if (!Array.isArray(def)) continue
    const opts = isRecord(def[1]) ? def[1] : undefined
    // Socket-only inputs consume no widget. Explicit widget types include custom controls such as Painter.
    const kind: unknown = opts?.widgetType ?? def[0]
    const widget = typeof opts?.widgetType === 'string' || Array.isArray(kind) || (typeof kind === 'string' && WIDGET_TYPES.has(kind))
    if (opts?.forceInput === true || !widget) continue
    const fullName = prefix ? `${prefix}.${rawName}` : rawName
    const pos = state.cursor++
    const val = state.named && Object.hasOwn(state.named, fullName)
      ? state.named[fullName]
      : pos < state.positional.length ? state.positional[pos] : opts?.default
    if (!linkedNames.has(fullName) && val !== undefined) out[fullName] = val

    if (kind === 'COMFY_DYNAMICCOMBO_V3') {
      const options = Array.isArray(opts?.['options']) ? opts['options'] : []
      const chosen: unknown = options.find(opt => isRecord(opt) && opt['key'] === val)
      if (isRecord(chosen) && isRecord(chosen['inputs'])) {
        readWidgetInputs(chosen['inputs'], undefined, state, linkedNames, fullName, out)
      }
      continue
    }

    // Skip frontend-only control_after_generate widget value after seed/INT controls.
    const nextPos = state.positional[state.cursor]
    const hasControlAfterGen = opts?.['control_after_generate'] === true
      || (kind === 'INT' && (rawName === 'seed' || rawName === 'noise_seed'))
    if (hasControlAfterGen && typeof nextPos === 'string' && CONTROL_AFTER_GENERATE_VALUES.has(nextPos)) {
      state.cursor += 1
    }

    // Skip frontend-only upload button sentinel on LoadImage / LoadAudio / LoadVideo.
    const nextUpload = state.positional[state.cursor]
    const hasUpload = opts?.['image_upload'] === true || opts?.['audio_upload'] === true || opts?.['video_upload'] === true
    if (hasUpload && typeof nextUpload === 'string' && UPLOAD_SENTINELS.has(nextUpload)) {
      state.cursor += 1
    }
  }
}

/**
 * Convert a ComfyUI UI-format workflow (`{ nodes, links, definitions, extra }`) into ComfyUI API format using
 * `/object_info`, while preserving Tier 1 (`extra.linearData`) and Tier 2 (top-level subgraph input targets) hints.
 * @throws Error for cyclic subgraphs or virtual connections, missing node schemas, or no executable nodes.
 */
export function convertUiWorkflowWithHints(
  rawUi: UiWorkflow,
  objectInfo: Record<string, unknown>,
): { graph: ComfyGraph; hints: UiConversionHints } {
  const subgraphs = new Map(rawUi.definitions?.subgraphs?.map(sg => [sg.id, sg]))
  const output: ComfyGraph = {}
  const activeDefinitions = new Set<string>()
  const ports = new Map<string, UiExposedInput[]>()

  interface ExpandedSubgraph {
    resolveOutput: (slotIndex: number) => ResolvedSource | null
  }

  function expandScope(
    nodes: readonly UiNode[],
    rawLinks: unknown[] | undefined,
    prefix: string,
    inputNodeId: string | null,
    externalInputs: ReadonlyMap<number, ResolvedSource>,
    parentSetter?: (name: string) => ResolvedSource | null,
  ): {
    resolveLink: (linkId: number) => ResolvedSource | null
  } {
    const links = normalizeLinks(rawLinks)
    const nodesById = new Map<string, UiNode>()
    // KJNodes looks up a named connection in the current graph first, then in its parents.
    const setters = new Map<string, UiNode>()
    for (const node of nodes) {
      nodesById.set(String(node.id), node)
      if (node.type !== 'SetNode' || node.mode === 2) continue
      const name = widgetState(node).positional[0]
      if (typeof name === 'string' && name && !setters.has(name)) setters.set(name, node)
    }

    const resolving = new Set<string>()
    function resolveSetter(name: string): ResolvedSource | null {
      const setter = setters.get(name)
      if (!setter) return parentSetter?.(name) ?? null
      if (resolving.has(name)) throw new Error('Cyclic ComfyUI virtual connection.')
      resolving.add(name)
      const id = setter.inputs?.[0]?.link
      const source = id == null ? null : resolveLink(id)
      resolving.delete(name)
      return source
    }

    const expandedSubgraphs = new Map<string, ExpandedSubgraph>()
    const expanding = new Set<string>()

    function resolveLink(linkId: number, visited = new Set<number>()): ResolvedSource | null {
      if (visited.has(linkId)) return null
      visited.add(linkId)
      const link = links.get(linkId)
      if (link === undefined) return null
      const originKey = String(link.originId)

      if (inputNodeId !== null && originKey === inputNodeId) {
        return externalInputs.get(link.originSlot) ?? null
      }

      const originNode = nodesById.get(originKey)
      if (originNode === undefined || originNode.mode === 2) return null
      if (originNode.type === 'GetNode') {
        const name = widgetState(originNode).positional[0]
        return typeof name === 'string' ? resolveSetter(name) : null
      }

      if (originNode.type === 'PrimitiveNode') {
        const val = Array.isArray(originNode.widgets_values) ? originNode.widgets_values[0] : undefined
        return val === undefined ? null : { kind: 'value', value: val }
      }

      if (originNode.type === 'Reroute' || originNode.type === 'SetNode' || originNode.mode === 4) {
        const inputs = originNode.inputs ?? []
        const matched = inputs.find(slot => slot.link != null && (slot.type === link.type || slot.type === '*'))
          ?? inputs.find(slot => slot.link != null)
        return matched?.link != null ? resolveLink(matched.link, visited) : null
      }

      // Consumers can precede their producers in a saved workflow.
      expandNode(originNode)
      const sg = expandedSubgraphs.get(originKey)
      if (sg !== undefined) return sg.resolveOutput(link.originSlot)

      if (SKIP_TYPES.has(originNode.type)) return null
      return { kind: 'link', node: `${prefix}${originKey}`, slot: link.originSlot }
    }

    function expandNode(node: UiNode): void {
      const sgDef = subgraphs.get(node.type)
      const nodeKey = String(node.id)
      if (!sgDef || expandedSubgraphs.has(nodeKey)) return
      if (expanding.has(nodeKey) || activeDefinitions.has(node.type)) throw new Error('Cyclic ComfyUI subgraph.')
      expanding.add(nodeKey)
      const sgInputs = sgDef.inputs ?? []
      const parentInputsByName = new Map<string, UiInputSlot>()
      for (const slot of node.inputs ?? []) parentInputsByName.set(slot.name, slot)
      const { positional, named } = widgetState(node)
      const boundInputs = new Map<number, ResolvedSource>()
      const exposed: UiExposedInput[] = []
      let widgetIdx = 0
      for (const [slotIdx, port] of sgInputs.entries()) {
        const parentSlot = parentInputsByName.get(port.name)
        const widget = port.type && WIDGET_TYPES.has(port.type) ? positional[widgetIdx++] : undefined
        if (parentSlot?.link != null) {
          const resolved = resolveLink(parentSlot.link)
          if (resolved !== null) boundInputs.set(slotIdx, resolved)
          continue
        }
        const value = named && Object.hasOwn(named, port.name) ? named[port.name] : widget
        if (value === undefined) continue
        const source: ResolvedSource = { kind: 'value', value }
        if (prefix === '') {
          const label = parentSlot?.label ?? port.label
          source.port = { name: port.name, ...label && { label }, ...port.type && { type: port.type }, targets: [] }
          exposed.push(source.port)
        }
        boundInputs.set(slotIdx, source)
      }
      if (exposed.length) ports.set(nodeKey, exposed)

      const sgPrefix = `${prefix}${nodeKey}:`
      activeDefinitions.add(node.type)
      const inner = expandScope(
        sgDef.nodes ?? [],
        sgDef.links,
        sgPrefix,
        sgDef.inputNode !== undefined ? String(sgDef.inputNode.id) : '-10',
        boundInputs,
        resolveSetter,
      )
      activeDefinitions.delete(node.type)
      expanding.delete(nodeKey)
      const sgOutputs = sgDef.outputs ?? []
      expandedSubgraphs.set(nodeKey, {
        resolveOutput(slotIndex: number): ResolvedSource | null {
          const linkId = sgOutputs[slotIndex]?.linkIds?.[0]
          return linkId === undefined ? null : inner.resolveLink(linkId)
        },
      })
    }

    for (const node of nodes) {
      if (node.mode === 2 || node.mode === 4 || SKIP_TYPES.has(node.type)) continue
      if (subgraphs.has(node.type)) {
        expandNode(node)
        continue
      }
      const nodeDef = objectInfo[node.type]
      if (!isRecord(nodeDef) || !isRecord(nodeDef['input'])) {
        throw new Error(
          `Cannot convert UI workflow: worker /object_info has no schema for node "${node.type}". `
          + 'Ensure the node is installed on ComfyUI, or export API-format JSON from ComfyUI.',
        )
      }

      const flattenedId = `${prefix}${String(node.id)}`
      const apiInputs: Record<string, unknown> = {}
      const linkedNames = new Set<string>()
      for (const slot of node.inputs ?? []) {
        if (slot.link == null) continue
        const resolved = resolveLink(slot.link)
        if (resolved === null) continue
        linkedNames.add(slot.name)
        if (resolved.kind === 'link') {
          apiInputs[slot.name] = [resolved.node, resolved.slot]
        } else {
          apiInputs[slot.name] = resolved.value
          const targets = resolved.port?.targets
          if (targets && !targets.some(t => t.node === flattenedId && t.input === slot.name)) {
            targets.push({ node: flattenedId, input: slot.name })
          }
        }
      }

      const rawOrder = isRecord(nodeDef['input_order']) ? nodeDef['input_order'] : undefined
      const inputOrder = rawOrder === undefined ? undefined : {
        ...Array.isArray(rawOrder['required']) ? { required: rawOrder['required'] as string[] } : {},
        ...Array.isArray(rawOrder['optional']) ? { optional: rawOrder['optional'] as string[] } : {},
      }
      readWidgetInputs(nodeDef['input'], inputOrder, widgetState(node), linkedNames, '', apiInputs)

      const apiNode: ComfyGraphNode = {
        class_type: node.type,
        inputs: apiInputs,
        ...typeof node.title === 'string' && node.title.trim() ? { _meta: { title: node.title.trim() } } : {},
      }
      output[flattenedId] = apiNode
    }

    return { resolveLink }
  }

  expandScope(rawUi.nodes, rawUi.links, '', null, new Map())
  if (Object.keys(output).length === 0) {
    throw new Error('UI workflow contained no executable ComfyUI nodes.')
  }

  // Extract Tier 1 hints from ComfyUI App Mode (`extra.linearData`) when present.
  const linearOutputs: string[] = []
  const linearInputs: UiExposedInput[] = []
  const linearData = isRecord(rawUi.extra) && isRecord(rawUi.extra['linearData']) ? rawUi.extra['linearData'] : undefined
  // App Mode also stores subgraph UUIDs where the API graph uses instance IDs.
  function matchNode(id: string): string | undefined {
    if (Object.hasOwn(output, id)) return id
    const tail = id.split(':').at(-1)
    return Object.keys(output).find(key => key === tail || key.endsWith(`:${tail}`))
  }
  if (Array.isArray(linearData?.outputs)) {
    for (const item of linearData.outputs) {
      if (typeof item !== 'string' && typeof item !== 'number') continue
      const id = matchNode(String(item))
      if (id !== undefined) linearOutputs.push(id)
    }
  }
  if (Array.isArray(linearData?.inputs)) {
    for (const entry of linearData.inputs) {
      if (!Array.isArray(entry) || (typeof entry[0] !== 'string' && typeof entry[0] !== 'number')) continue
      const label = typeof entry[1] === 'string' ? entry[1].trim() : ''
      const parts = String(entry[0]).split(':')
      const name = parts.length > 1 ? parts.pop() : label
      if (!name) continue
      const id = parts.join(':')
      const port = ports.get(id)?.find(p => p.name === name || p.label === name)
      if (port?.targets.length) {
        linearInputs.push({ ...port, ...label && { label } })
        continue
      }
      const node = matchNode(id)
      if (node === undefined) continue
      const value = output[node]?.inputs[name]
      if (value !== undefined && !Array.isArray(value)) {
        linearInputs.push({ name, ...label && { label }, targets: [{ node, input: name }] })
      }
    }
  }

  const subgraphInputs = [...ports.values()].flat().filter(e => e.targets.length > 0)
  return { graph: output, hints: { linearOutputs, linearInputs, subgraphInputs } }
}

/**
 * Convert a ComfyUI UI-format workflow (`{ nodes, links, definitions }`) into ComfyUI API format using `/object_info`.
 * @throws Error for cyclic subgraphs or virtual connections, missing node schemas, or no executable nodes.
 */
export function convertUiWorkflowToApi(rawUi: UiWorkflow, objectInfo: Record<string, unknown>): ComfyGraph {
  return convertUiWorkflowWithHints(rawUi, objectInfo).graph
}
