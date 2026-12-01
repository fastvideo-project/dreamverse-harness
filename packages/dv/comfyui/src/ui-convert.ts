/**
 * Lightweight ComfyUI UI-format (`{ nodes, links }`) to API-format (`POST /prompt`) converter using `/object_info`.
 * Supports standard widgets, `control_after_generate`, upload button sentinels, V3 dynamic combos, autogrow links,
 * muted/bypassed nodes, Reroute/Note/PrimitiveNode pass-throughs, and recursive `definitions.subgraphs` flattening.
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
  id: number
  originId: number | string
  originSlot: number
  targetId: number | string
  targetSlot: number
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
  | { kind: 'value'; value: unknown; provenanceKey?: string }

const SKIP_TYPES = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode'])
const CONTROL_AFTER_GENERATE_VALUES = new Set(['fixed', 'increment', 'decrement', 'randomize'])
const UPLOAD_SENTINELS = new Set(['image', 'audio', 'video'])
const WIDGET_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO', 'COMFY_DYNAMICCOMBO_V3'])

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
      const id = Number(item[0])
      map.set(id, {
        id,
        originId: item[1] as number | string,
        originSlot: Number(item[2]),
        targetId: item[3] as number | string,
        targetSlot: Number(item[4]),
        type: typeof item[5] === 'string' ? item[5] : '*',
      })
    } else if (isRecord(item) && item['id'] !== undefined) {
      const id = Number(item['id'])
      map.set(id, {
        id,
        originId: item['origin_id'] as number | string,
        originSlot: Number(item['origin_slot']),
        targetId: item['target_id'] as number | string,
        targetSlot: Number(item['target_slot']),
        type: typeof item['type'] === 'string' ? item['type'] : '*',
      })
    }
  }
  return map
}

function isWidgetSpec(spec: unknown): boolean {
  if (!Array.isArray(spec) || spec.length === 0) return false
  const kind: unknown = spec[0]
  if (Array.isArray(kind)) return true
  return typeof kind === 'string' && WIDGET_TYPES.has(kind)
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
    if (!isWidgetSpec(def) || !Array.isArray(def)) continue
    const fullName = prefix ? `${prefix}.${rawName}` : rawName
    const kind: unknown = def[0]
    const opts = isRecord(def[1]) ? def[1] : undefined
    const isLinked = linkedNames.has(fullName)

    if (kind === 'COMFY_DYNAMICCOMBO_V3') {
      const val = state.named !== undefined && Object.hasOwn(state.named, fullName)
        ? state.named[fullName]
        : state.positional[state.cursor]
      if (state.cursor < state.positional.length) state.cursor += 1
      if (!isLinked && val !== undefined) out[fullName] = val
      const options = Array.isArray(opts?.['options']) ? opts['options'] : []
      const chosen: unknown = options.find(opt => isRecord(opt) && opt['key'] === val)
      if (isRecord(chosen) && isRecord(chosen['inputs'])) {
        readWidgetInputs(chosen['inputs'], undefined, state, linkedNames, fullName, out)
      }
      continue
    }

    let val: unknown
    if (state.named !== undefined && Object.hasOwn(state.named, fullName)) {
      val = state.named[fullName]
      if (state.cursor < state.positional.length) state.cursor += 1
    } else if (state.cursor < state.positional.length) {
      val = state.positional[state.cursor]
      state.cursor += 1
    } else if (opts !== undefined && Object.hasOwn(opts, 'default')) {
      val = opts['default']
    }

    if (!isLinked && val !== undefined) out[fullName] = val

    // Skip frontend-only control_after_generate widget value after seed/INT controls.
    const nextPos = state.positional[state.cursor]
    const hasControlAfterGen = opts?.['control_after_generate'] === true
      || (kind === 'INT' && (rawName === 'seed' || rawName === 'noise_seed')
        && typeof nextPos === 'string' && CONTROL_AFTER_GENERATE_VALUES.has(nextPos))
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
 * `/object_info`, while preserving Tier 1 (`extra.linearData`) and Tier 2 (top-level subgraph input provenance) hints.
 * @throws Error when `/object_info` is missing a required node schema or the workflow has no executable nodes.
 */
export function convertUiWorkflowWithHints(
  rawUi: UiWorkflow,
  objectInfo: Record<string, unknown>,
): { graph: ComfyGraph; hints: UiConversionHints } {
  const subgraphs = new Map<string, UiSubgraphDef>()
  for (const sg of rawUi.definitions?.subgraphs ?? []) {
    if (typeof sg.id === 'string') subgraphs.set(sg.id, sg)
  }

  const output: ComfyGraph = {}
  const provenanceEntries = new Map<string, UiExposedInput>()

  interface ExpandedSubgraph {
    resolveOutput: (slotIndex: number) => ResolvedSource | null
  }

  function expandScope(
    nodes: readonly UiNode[],
    rawLinks: unknown[] | undefined,
    prefix: string,
    inputNodeId: string | null,
    externalInputs: ReadonlyMap<number, ResolvedSource>,
  ): {
    resolveLink: (linkId: number) => ResolvedSource | null
    nodesById: Map<string, UiNode>
  } {
    const links = normalizeLinks(rawLinks)
    const nodesById = new Map<string, UiNode>()
    for (const node of nodes) nodesById.set(String(node.id), node)

    const expandedSubgraphs = new Map<string, ExpandedSubgraph>()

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

      if (originNode.type === 'PrimitiveNode') {
        const val = Array.isArray(originNode.widgets_values) ? originNode.widgets_values[0] : undefined
        return val === undefined ? null : { kind: 'value', value: val }
      }

      if (originNode.type === 'Reroute' || originNode.mode === 4) {
        const inputs = originNode.inputs ?? []
        const matched = inputs.find(slot => slot.link != null && (slot.type === link.type || slot.type === '*'))
          ?? inputs.find(slot => slot.link != null)
        return matched?.link != null ? resolveLink(matched.link, visited) : null
      }

      const sg = expandedSubgraphs.get(originKey)
      if (sg !== undefined) return sg.resolveOutput(link.originSlot)

      if (SKIP_TYPES.has(originNode.type)) return null
      return { kind: 'link', node: `${prefix}${originKey}`, slot: link.originSlot }
    }

    // 1. Expand subgraphs first so downstream link resolution can look up their outputs.
    for (const node of nodes) {
      if (node.mode === 2 || node.mode === 4) continue
      const sgDef = subgraphs.get(node.type)
      if (sgDef === undefined) continue
      const nodeKey = String(node.id)
      const sgInputs = sgDef.inputs ?? []
      const parentInputsByName = new Map<string, UiInputSlot>()
      for (const slot of node.inputs ?? []) parentInputsByName.set(slot.name, slot)
      const positionalWidgets = Array.isArray(node.widgets_values) ? node.widgets_values : []
      const namedWidgets = node.widgets_values_named

      const boundInputs = new Map<number, ResolvedSource>()
      let widgetIdx = 0
      for (const [slotIdx, port] of sgInputs.entries()) {
        const parentSlot = parentInputsByName.get(port.name)
        const isWidgetPort = port.type !== undefined && WIDGET_TYPES.has(port.type)
        const label = parentSlot?.label ?? port.label
        const provenanceKey = prefix === '' ? `${nodeKey}:${slotIdx}:${port.name}` : undefined
        const registerProvenance = (): string | undefined => {
          if (provenanceKey === undefined) return undefined
          if (!provenanceEntries.has(provenanceKey)) {
            provenanceEntries.set(provenanceKey, {
              name: port.name,
              ...label ? { label } : {},
              ...port.type ? { type: port.type } : {},
              targets: [],
            })
          }
          return provenanceKey
        }
        if (parentSlot?.link != null) {
          const resolved = resolveLink(parentSlot.link)
          if (resolved !== null) boundInputs.set(slotIdx, resolved)
          if (isWidgetPort && widgetIdx < positionalWidgets.length) widgetIdx += 1
        } else if (namedWidgets !== undefined && Object.hasOwn(namedWidgets, port.name)) {
          const key = registerProvenance()
          boundInputs.set(slotIdx, {
            kind: 'value',
            value: namedWidgets[port.name],
            ...key === undefined ? {} : { provenanceKey: key },
          })
          if (isWidgetPort && widgetIdx < positionalWidgets.length) widgetIdx += 1
        } else if (isWidgetPort && widgetIdx < positionalWidgets.length) {
          const key = registerProvenance()
          boundInputs.set(slotIdx, {
            kind: 'value',
            value: positionalWidgets[widgetIdx],
            ...key === undefined ? {} : { provenanceKey: key },
          })
          widgetIdx += 1
        }
      }

      const sgPrefix = `${prefix}${nodeKey}:`
      const inner = expandScope(
        sgDef.nodes ?? [],
        sgDef.links,
        sgPrefix,
        sgDef.inputNode !== undefined ? String(sgDef.inputNode.id) : '-10',
        boundInputs,
      )
      const sgOutputs = sgDef.outputs ?? []
      expandedSubgraphs.set(nodeKey, {
        resolveOutput(slotIndex: number): ResolvedSource | null {
          const linkId = sgOutputs[slotIndex]?.linkIds?.[0]
          return linkId === undefined ? null : inner.resolveLink(linkId)
        },
      })
    }

    // 2. Emit every executable non-subgraph node in this scope.
    for (const node of nodes) {
      if (node.mode === 2 || node.mode === 4) continue
      if (SKIP_TYPES.has(node.type) || subgraphs.has(node.type)) continue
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
          if (resolved.provenanceKey !== undefined) {
            const entry = provenanceEntries.get(resolved.provenanceKey)
            if (entry !== undefined && !entry.targets.some(t => t.node === flattenedId && t.input === slot.name)) {
              entry.targets.push({ node: flattenedId, input: slot.name })
            }
          }
        }
      }

      const rawOrder = isRecord(nodeDef['input_order']) ? nodeDef['input_order'] : undefined
      const inputOrder = rawOrder === undefined ? undefined : {
        ...Array.isArray(rawOrder['required']) ? { required: rawOrder['required'] as string[] } : {},
        ...Array.isArray(rawOrder['optional']) ? { optional: rawOrder['optional'] as string[] } : {},
      }
      const state: WidgetReadState = {
        positional: Array.isArray(node.widgets_values) ? node.widgets_values : [],
        cursor: 0,
        named: node.widgets_values_named ?? (isRecord(node.widgets_values) ? node.widgets_values : undefined),
      }
      readWidgetInputs(nodeDef['input'], inputOrder, state, linkedNames, '', apiInputs)

      const apiNode: ComfyGraphNode = {
        class_type: node.type,
        inputs: apiInputs,
        ...typeof node.title === 'string' && node.title.trim() ? { _meta: { title: node.title.trim() } } : {},
      }
      output[flattenedId] = apiNode
    }

    return { resolveLink, nodesById }
  }

  expandScope(rawUi.nodes, rawUi.links, '', null, new Map())
  if (Object.keys(output).length === 0) {
    throw new Error('UI workflow contained no executable ComfyUI nodes.')
  }

  // Extract Tier 1 hints from ComfyUI App Mode (`extra.linearData`) when present.
  const linearOutputs: string[] = []
  const linearInputs: UiExposedInput[] = []
  const linearData = isRecord(rawUi.extra) && isRecord(rawUi.extra['linearData']) ? rawUi.extra['linearData'] : undefined
  if (linearData !== undefined) {
    if (Array.isArray(linearData['outputs'])) {
      for (const item of linearData['outputs']) {
        const rawId = typeof item === 'string' || typeof item === 'number' ? String(item) : ''
        if (!rawId) continue
        if (Object.hasOwn(output, rawId)) {
          linearOutputs.push(rawId)
        } else {
          // Support "<subgraphUuid>:<nodeId>" format by matching trailing node ID segment.
          const tail = rawId.split(':').at(-1)
          const match = tail ? Object.keys(output).find(k => k === tail || k.endsWith(`:${tail}`)) : undefined
          if (match !== undefined) linearOutputs.push(match)
        }
      }
    }
    if (Array.isArray(linearData['inputs'])) {
      for (const entry of linearData['inputs']) {
        if (!Array.isArray(entry) || entry.length === 0) continue
        const rawId = typeof entry[0] === 'string' || typeof entry[0] === 'number' ? String(entry[0]) : ''
        const label = typeof entry[1] === 'string' && entry[1].trim() ? entry[1].trim() : undefined
        if (!rawId) continue
        // Formats: "<nodeId>:<widgetName>", "<subgraphUuid>:<nodeId>:<widgetName>", or "<nodeId>" + label.
        const parts = rawId.split(':')
        let nodeId: string | undefined
        let widgetName: string | undefined
        if (parts.length >= 2) {
          widgetName = parts.at(-1)
          const candidateNode = parts.slice(0, -1).join(':')
          if (Object.hasOwn(output, candidateNode)) {
            nodeId = candidateNode
          } else {
            const tailNode = parts.at(-2)
            nodeId = tailNode ? Object.keys(output).find(k => k === tailNode || k.endsWith(`:${tailNode}`)) : undefined
          }
        } else if (Object.hasOwn(output, rawId) && label !== undefined) {
          nodeId = rawId
          widgetName = label
        }
        if (nodeId !== undefined && widgetName !== undefined) {
          const targetVal = output[nodeId]?.inputs[widgetName]
          if (targetVal !== undefined && !Array.isArray(targetVal)) {
            linearInputs.push({
              name: widgetName,
              ...label ? { label } : {},
              targets: [{ node: nodeId, input: widgetName }],
            })
          } else {
            // Also check if linearData pointed at a top-level subgraph exposed widget.
            const sgMatch = [...provenanceEntries.values()].find(
              e => e.name === widgetName || (label !== undefined && e.label === label),
            )
            if (sgMatch !== undefined && sgMatch.targets.length > 0) {
              linearInputs.push({
                name: sgMatch.name,
                ...label ? { label } : sgMatch.label ? { label: sgMatch.label } : {},
                ...sgMatch.type ? { type: sgMatch.type } : {},
                targets: [...sgMatch.targets],
              })
            }
          }
        }
      }
    }
  }

  const subgraphInputs = [...provenanceEntries.values()].filter(e => e.targets.length > 0)
  return { graph: output, hints: { linearOutputs, linearInputs, subgraphInputs } }
}

/**
 * Convert a ComfyUI UI-format workflow (`{ nodes, links, definitions }`) into ComfyUI API format using `/object_info`.
 * @throws Error when `/object_info` is missing a required node schema or the workflow has no executable nodes.
 */
export function convertUiWorkflowToApi(rawUi: UiWorkflow, objectInfo: Record<string, unknown>): ComfyGraph {
  return convertUiWorkflowWithHints(rawUi, objectInfo).graph
}
