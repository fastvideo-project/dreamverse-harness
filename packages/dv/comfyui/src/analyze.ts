/**
 * Parse uploaded ComfyUI workflows (API JSON or ComfyUI-generated PNG metadata) and auto-infer a DreamVerse
 * {@link WorkflowBinding} using graph heuristics plus optional `/object_info` from the worker.
 */
import { inflateSync } from 'node:zlib'
import type {
  AnalyzedInputCandidate, AnalyzedOutputCandidate, ComfyGraph, ComfyGraphNode, ComfyModality, ComfyTask,
  ExtraParamBinding, NodeInputTarget, ReferenceBinding, WorkflowBinding,
} from './types.ts'
import { convertUiWorkflowWithHints, isUiWorkflow, type UiConversionHints, type UiExposedInput } from './ui-convert.ts'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'number'
}

/**
 * Extract the embedded ComfyUI API `prompt` JSON from a ComfyUI-generated PNG (`tEXt` or `iTXt` chunk).
 * @returns the raw UTF-8 JSON string, or null if the PNG carries no `prompt` metadata chunk.
 */
export function extractPromptFromPng(bytes: Uint8Array): string | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length) break
    const data = buf.subarray(dataStart, dataEnd)
    if (type === 'tEXt') {
      const nul = data.indexOf(0)
      if (nul > 0 && data.subarray(0, nul).toString('latin1') === 'prompt') {
        return data.subarray(nul + 1).toString('utf8')
      }
    } else if (type === 'iTXt') {
      const nul = data.indexOf(0)
      if (nul > 0 && data.subarray(0, nul).toString('latin1') === 'prompt' && nul + 3 < data.length) {
        const compressed = data[nul + 1] === 1
        // Skip compression flag, method, language tag NUL, translated keyword NUL.
        const langEnd = data.indexOf(0, nul + 3)
        if (langEnd >= 0) {
          const transEnd = data.indexOf(0, langEnd + 1)
          if (transEnd >= 0) {
            const payload = data.subarray(transEnd + 1)
            return (compressed ? inflateSync(payload) : payload).toString('utf8')
          }
        }
      }
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  return null
}

/**
 * Parse raw workflow bytes (API-format JSON, UI-format JSON when `objectInfo` is supplied, or a ComfyUI-generated PNG)
 * into a validated {@link ComfyGraph} plus optional Tier 1/2 {@link UiConversionHints} preserved from UI JSON.
 */
export function parseWorkflowUploadWithHints(
  bytes: Uint8Array, filename = 'workflow.json', objectInfo?: Record<string, unknown>,
): { graph: ComfyGraph; uiHints?: UiConversionHints } {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  let rawText: string
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const extracted = extractPromptFromPng(buf)
    if (extracted === null) {
      throw new Error(`PNG "${filename}" does not contain embedded ComfyUI API workflow metadata (prompt chunk).`)
    }
    rawText = extracted
  } else {
    try {
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    } catch {
      throw new Error(`Workflow file "${filename}" must be UTF-8 JSON or a ComfyUI-generated PNG.`)
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(`Workflow file "${filename}" is not valid JSON.`)
  }
  if (isUiWorkflow(parsed)) {
    if (objectInfo === undefined) {
      throw new Error(
        'This file is in ComfyUI UI workflow format. Connect a running ComfyUI worker so DreamVerse can convert it '
        + 'via /object_info, or use Workflow → Export (API) in ComfyUI.',
      )
    }
    const converted = convertUiWorkflowWithHints(parsed, objectInfo)
    return { graph: validateComfyGraph(converted.graph), uiHints: converted.hints }
  }
  return { graph: validateComfyGraph(parsed) }
}

/**
 * Parse raw workflow bytes (API-format JSON, UI-format JSON when `objectInfo` is supplied, or a ComfyUI-generated PNG)
 * into a validated {@link ComfyGraph}.
 */
export function parseWorkflowUpload(
  bytes: Uint8Array, filename = 'workflow.json', objectInfo?: Record<string, unknown>,
): ComfyGraph {
  return parseWorkflowUploadWithHints(bytes, filename, objectInfo).graph
}

/** Validate that a parsed JSON value is a non-empty ComfyUI API-format prompt graph. */
export function validateComfyGraph(value: unknown): ComfyGraph {
  if (!isRecord(value)) throw new Error('ComfyUI workflow must be a JSON object mapping node IDs to nodes.')
  if (Array.isArray(value['nodes']) && Array.isArray(value['links'])) {
    throw new Error(
      'This file is in ComfyUI UI workflow format. In ComfyUI, enable Dev Mode or use Workflow → Export (API) '
      + '(or upload a ComfyUI-generated PNG) to get the API-format JSON.',
    )
  }
  const entries = Object.entries(value)
  if (entries.length === 0) throw new Error('ComfyUI workflow graph has no nodes.')
  const graph: ComfyGraph = {}
  for (const [id, rawNode] of entries) {
    if (!isRecord(rawNode) || typeof rawNode['class_type'] !== 'string' || rawNode['class_type'].trim() === ''
      || !isRecord(rawNode['inputs'])) {
      throw new Error(`Node "${id}" must have a string class_type and an inputs object (ComfyUI API format).`)
    }
    const meta = isRecord(rawNode['_meta']) && typeof rawNode['_meta']['title'] === 'string'
      ? { title: rawNode['_meta']['title'] } : undefined
    graph[id] = {
      class_type: rawNode['class_type'],
      inputs: { ...rawNode['inputs'] },
      ...meta === undefined ? {} : { _meta: meta },
    }
  }
  return graph
}

/** Convert a display name or filename into a valid DreamVerse model alias slug. */
export function slugifyWorkflowId(input: string): string {
  const base = input.replace(/\.(?:api\.)?json$/iu, '').replace(/\.png$/iu, '')
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 120)
  return slug || 'comfyui-workflow'
}

// Offline fallbacks used only when `/object_info` is unavailable (or omits a custom node's upload flag).
const FALLBACK_OUTPUT_NODES: Readonly<Record<string, { field: string; modality: ComfyModality; isPreview?: boolean }>> = {
  SaveVideo: { field: 'images', modality: 'video' },
  VHS_VideoCombine: { field: 'gifs', modality: 'video' },
  SaveImage: { field: 'images', modality: 'image' },
  SaveImageAdvanced: { field: 'images', modality: 'image' },
  SaveAnimatedWEBP: { field: 'images', modality: 'video' },
  SaveAnimatedPNG: { field: 'images', modality: 'video' },
  SaveAudio: { field: 'audio', modality: 'audio' },
  SaveAudioMP3: { field: 'audio', modality: 'audio' },
  SaveAudioOpus: { field: 'audio', modality: 'audio' },
  SaveAudioFLAC: { field: 'audio', modality: 'audio' },
  SaveAudioAdvanced: { field: 'audio', modality: 'audio' },
}

const FALLBACK_LOADER_NODES: Readonly<Record<string, { input: string; mediaType: 'image' | 'video' | 'audio' }>> = {
  LoadImage: { input: 'image', mediaType: 'image' },
  LoadImageMask: { input: 'image', mediaType: 'image' },
  LoadVideo: { input: 'file', mediaType: 'video' },
  VHS_LoadVideo: { input: 'video', mediaType: 'video' },
  VHS_LoadVideoPath: { input: 'video', mediaType: 'video' },
  LoadAudio: { input: 'audio', mediaType: 'audio' },
}

const SEED_INPUT_NAMES = new Set(['noise_seed', 'seed'])
const PROMPT_INPUT_NAMES = new Set(['prompt', 'text', 'positive', 'caption'])
const LENGTH_INPUT_NAMES = new Set(['length', 'num_frames', 'frame_count', 'frames'])

interface ClassifiedOutput {
  field: string
  modality: ComfyModality
  isPreview: boolean
}

function getObjectInfoInputEntries(
  objectInfo: Record<string, unknown> | undefined, classType: string,
): Array<[string, unknown]> {
  const nodeDef = objectInfo?.[classType]
  if (!isRecord(nodeDef) || !isRecord(nodeDef['input'])) return []
  const req = isRecord(nodeDef['input']['required']) ? Object.entries(nodeDef['input']['required']) : []
  const opt = isRecord(nodeDef['input']['optional']) ? Object.entries(nodeDef['input']['optional']) : []
  return [...req, ...opt]
}

/** Tier 3: Classify a terminal media output node from `/object_info` `output_node: true` + input types. */
function classifyOutputNode(
  node: ComfyGraphNode, objectInfo: Record<string, unknown> | undefined,
): ClassifiedOutput | undefined {
  const nodeDef = objectInfo?.[node.class_type]
  if (isRecord(nodeDef) && typeof nodeDef['output_node'] === 'boolean') {
    if (!nodeDef['output_node']) return undefined
    const entries = getObjectInfoInputEntries(objectInfo, node.class_type)
    const types = new Set<string>()
    let hasFilenamePrefix = false
    for (const [name, spec] of entries) {
      if (name === 'filename_prefix') hasFilenamePrefix = true
      if (Array.isArray(spec) && typeof spec[0] === 'string') types.add(spec[0])
    }
    const isPreview = !hasFilenamePrefix && /preview/iu.test(node.class_type) && !/save/iu.test(node.class_type)
    if (types.has('VIDEO')) {
      return { field: node.class_type === 'VHS_VideoCombine' ? 'gifs' : 'images', modality: 'video', isPreview }
    }
    if (types.has('IMAGE') && (/video|animated|gif/iu.test(node.class_type) || node.class_type === 'VHS_VideoCombine')) {
      return { field: node.class_type === 'VHS_VideoCombine' ? 'gifs' : 'images', modality: 'video', isPreview }
    }
    if (types.has('AUDIO')) {
      return { field: 'audio', modality: 'audio', isPreview }
    }
    if (types.has('IMAGE')) {
      return { field: 'images', modality: 'image', isPreview }
    }
    // Non-media output node (e.g. SaveLatent, CheckpointSave, ShowText, SaveLoRA).
    return undefined
  }
  const fb = FALLBACK_OUTPUT_NODES[node.class_type]
  return fb === undefined ? undefined : { field: fb.field, modality: fb.modality, isPreview: fb.isPreview === true }
}

/** Tier 3: Classify a media loader node from `/object_info` `*_upload: true` flags (with offline fallback). */
function classifyLoaderNode(
  node: ComfyGraphNode, objectInfo: Record<string, unknown> | undefined,
): { input: string; mediaType: 'image' | 'video' | 'audio' } | undefined {
  const entries = getObjectInfoInputEntries(objectInfo, node.class_type)
  for (const [name, spec] of entries) {
    if (!Array.isArray(spec) || !isRecord(spec[1])) continue
    const opts = spec[1]
    if (opts['video_upload'] === true) return { input: name, mediaType: 'video' }
    if (opts['audio_upload'] === true) return { input: name, mediaType: 'audio' }
    if (opts['image_upload'] === true) return { input: name, mediaType: 'image' }
  }
  return FALLBACK_LOADER_NODES[node.class_type]
}

/**
 * Tier 3: Trace backward along `CONDITIONING` links from sampler/guider `positive` & `negative` inputs
 * to find the actual upstream unlinked `STRING` leaf(s) feeding generation.
 */
function traceConditioningPrompts(
  graph: ComfyGraph, objectInfo: Record<string, unknown> | undefined,
): { positive: NodeInputTarget[]; negative: NodeInputTarget[] } {
  const posSeeds: string[] = []
  const negSeeds: string[] = []

  for (const node of Object.values(graph)) {
    const schemaByInput = new Map<string, string>()
    for (const [name, spec] of getObjectInfoInputEntries(objectInfo, node.class_type)) {
      if (Array.isArray(spec) && typeof spec[0] === 'string') schemaByInput.set(name, spec[0])
    }
    for (const [inputName, value] of Object.entries(node.inputs)) {
      if (!isLink(value)) continue
      const schemaType = schemaByInput.get(inputName)
      const isCondTyped = schemaType === 'CONDITIONING'
        || (schemaType === undefined && (inputName === 'positive' || inputName === 'negative' || inputName === 'conditioning'))
      if (!isCondTyped) continue
      const lower = inputName.toLowerCase()
      if (lower === 'positive' || lower === 'conditioning') posSeeds.push(value[0])
      else if (lower === 'negative') negSeeds.push(value[0])
    }
  }

  const collectUpstreamStrings = (seeds: readonly string[], allowNegativeTitle: boolean): NodeInputTarget[] => {
    const results: NodeInputTarget[] = []
    const seenTargets = new Set<string>()
    const queue = [...seeds]
    const visited = new Set<string>(seeds)
    let hops = 0
    while (queue.length > 0 && hops < 8) {
      hops += 1
      const batch = queue.splice(0)
      for (const nodeId of batch) {
        const node = graph[nodeId]
        if (node === undefined) continue
        const title = titleOf(node)
        const negTitled = isNegativeTitle(title)
        if (!allowNegativeTitle && negTitled) continue
        for (const [inputName, val] of Object.entries(node.inputs)) {
          if (isLink(val)) {
            if (!visited.has(val[0])) {
              visited.add(val[0])
              queue.push(val[0])
            }
            continue
          }
          if (typeof val !== 'string') continue
          const lowerInput = inputName.toLowerCase()
          const isPromptField = PROMPT_INPUT_NAMES.has(lowerInput)
            || (lowerInput === 'value' && node.class_type.startsWith('PrimitiveString'))
            || ((lowerInput === 'on_false' || lowerInput === 'on_true') && /switch/iu.test(node.class_type))
            || (allowNegativeTitle && lowerInput === 'negative_prompt')
          if (!isPromptField) continue
          if (!allowNegativeTitle && lowerInput === 'negative_prompt') continue
          const key = `${nodeId}\0${inputName}`
          if (!seenTargets.has(key)) {
            seenTargets.add(key)
            results.push({ node: nodeId, input: inputName })
          }
        }
      }
    }
    return results
  }

  return {
    positive: collectUpstreamStrings(posSeeds, false),
    negative: collectUpstreamStrings(negSeeds, true),
  }
}

interface InputSchemaInfo {
  valueType: 'string' | 'integer' | 'number' | 'boolean'
  options?: ReadonlyArray<string | number>
  min?: number
  max?: number
}

function readObjectInfoInput(
  objectInfo: Record<string, unknown> | undefined, classType: string, inputName: string, currentValue: unknown,
): InputSchemaInfo {
  const fallback: InputSchemaInfo = {
    valueType: typeof currentValue === 'boolean' ? 'boolean'
      : typeof currentValue === 'number' ? (Number.isInteger(currentValue) ? 'integer' : 'number')
        : 'string',
  }
  const nodeDef = objectInfo?.[classType]
  if (!isRecord(nodeDef) || !isRecord(nodeDef['input'])) return fallback
  const inputDef = (isRecord(nodeDef['input']['required']) ? nodeDef['input']['required'][inputName] : undefined)
    ?? (isRecord(nodeDef['input']['optional']) ? nodeDef['input']['optional'][inputName] : undefined)
  if (!Array.isArray(inputDef) || inputDef.length === 0) return fallback
  const spec: unknown = inputDef[0]
  const opts = isRecord(inputDef[1]) ? inputDef[1] : undefined
  if (Array.isArray(spec)) {
    const choices = spec.filter((v): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))
    if (choices.length > 0) {
      return { valueType: typeof choices[0] === 'number' ? (Number.isInteger(choices[0]) ? 'integer' : 'number') : 'string', options: choices }
    }
  }
  const min = typeof opts?.['min'] === 'number' && Number.isFinite(opts['min']) ? opts['min'] : undefined
  const max = typeof opts?.['max'] === 'number' && Number.isFinite(opts['max']) ? opts['max'] : undefined
  if (spec === 'INT') return { valueType: 'integer', ...min === undefined ? {} : { min }, ...max === undefined ? {} : { max } }
  if (spec === 'FLOAT') return { valueType: 'number', ...min === undefined ? {} : { min }, ...max === undefined ? {} : { max } }
  if (spec === 'BOOLEAN') return { valueType: 'boolean' }
  if (spec === 'STRING') return { valueType: 'string' }
  return fallback
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a))
  let y = Math.abs(Math.round(b))
  while (y !== 0) { const t = y; y = x % y; x = t }
  return x || 1
}

function aspectLabel(width: number, height: number): string {
  const ratio = width / height
  if (Math.abs(ratio - 16 / 9) < 0.08) return '16:9'
  if (Math.abs(ratio - 9 / 16) < 0.08) return '9:16'
  if (Math.abs(ratio - 1) < 0.05) return '1:1'
  if (Math.abs(ratio - 4 / 3) < 0.06) return '4:3'
  if (Math.abs(ratio - 3 / 4) < 0.06) return '3:4'
  const d = gcd(width, height)
  return `${Math.round(width / d)}:${Math.round(height / d)}`
}

function resolutionLabel(width: number, height: number): string {
  const shortSide = Math.min(width, height)
  return `${shortSide}p`
}

interface IntInputSpec {
  default?: number
  min?: number
  max?: number
  step?: number
}

function readIntSpec(
  objectInfo: Record<string, unknown> | undefined, classType: string, inputName: string,
): IntInputSpec {
  const nodeDef = objectInfo?.[classType]
  if (!isRecord(nodeDef) || !isRecord(nodeDef['input'])) return {}
  const raw = (isRecord(nodeDef['input']['required']) ? nodeDef['input']['required'][inputName] : undefined)
    ?? (isRecord(nodeDef['input']['optional']) ? nodeDef['input']['optional'][inputName] : undefined)
  if (!Array.isArray(raw) || !isRecord(raw[1])) return {}
  const opts = raw[1]
  const num = (k: string): number | undefined =>
    typeof opts[k] === 'number' && Number.isFinite(opts[k]) ? opts[k] : undefined
  const def = num('default')
  const min = num('min')
  const max = num('max')
  const step = num('step')
  return {
    ...def === undefined ? {} : { default: Math.round(def) },
    ...min === undefined ? {} : { min: Math.round(min) },
    ...max === undefined ? {} : { max: Math.round(max) },
    ...step !== undefined && step >= 1 ? { step: Math.round(step) } : {},
  }
}

const STANDARD_VIDEO_ASPECTS: ReadonlyArray<{ label: string; ratio: number }> = [
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
  { label: '1:1', ratio: 1 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
]

function snapToGrid(value: number, step: number, min: number, max: number): number {
  const snapped = Math.round(value / step) * step
  return Math.max(min, Math.min(max, Math.max(step, snapped)))
}

/** Synthesize standard video aspect ratios around the workflow's default pixel area, snapped to its grid step. */
function buildVideoFrameSizes(
  defaultWidth: number,
  defaultHeight: number,
  step: number,
  minW = step,
  maxW = 16384,
  minH = step,
  maxH = 16384,
): Record<string, { width: number; height: number }> {
  const defaultRatio = aspectLabel(defaultWidth, defaultHeight)
  const area = defaultWidth * defaultHeight
  const sizes: Record<string, { width: number; height: number }> = {
    [defaultRatio]: { width: defaultWidth, height: defaultHeight },
  }
  for (const { label, ratio } of STANDARD_VIDEO_ASPECTS) {
    if (Object.hasOwn(sizes, label)) continue
    const width = snapToGrid(Math.sqrt(area * ratio), step, minW, maxW)
    const height = snapToGrid(Math.sqrt(area / ratio), step, minH, maxH)
    sizes[label] = { width, height }
  }
  return sizes
}

/** Synthesize whole-second frame counts (1s..maxSec) respecting the node's `/object_info` cadence (`min + k * step`). */
function buildVideoNumFramesByDuration(
  defaultLength: number,
  fps: number,
  spec: IntInputSpec,
  maxDurationSec = 10,
): Record<string, number> {
  const defaultSec = Math.max(1, Math.round(defaultLength / fps))
  const base = spec.min ?? 1
  const cadence = spec.step ?? ((defaultLength - base) >= 0 && (defaultLength - base) % 4 === 0 ? 4 : 1)
  const maxFrames = spec.max ?? 16384
  const upperSec = Math.max(maxDurationSec, defaultSec)
  const table: Record<string, number> = {}
  const usedFrames = new Set<number>()

  for (let sec = 1; sec <= upperSec; sec += 1) {
    if (sec === defaultSec) {
      table[String(sec)] = defaultLength
      usedFrames.add(defaultLength)
      continue
    }
    const raw = Math.round(sec * fps)
    const k = Math.max(0, Math.round((raw - base) / cadence))
    const frames = base + k * cadence
    if (frames < base || frames > maxFrames || usedFrames.has(frames)) continue
    table[String(sec)] = frames
    usedFrames.add(frames)
  }
  return table
}

function titleOf(node: ComfyGraphNode): string {
  return node._meta?.title?.trim() ?? ''
}

function isNegativeTitle(title: string): boolean {
  return /\bnegative\b/iu.test(title)
}

function findFps(graph: ComfyGraph): number {
  for (const node of Object.values(graph)) {
    const fps = node.inputs['fps'] ?? node.inputs['frame_rate']
    if (typeof fps === 'number' && Number.isFinite(fps) && fps > 0 && fps <= 120) return fps
  }
  return 24
}

/** Check whether a node allocates/configures a latent or video/image frame canvas. */
function isLatentAllocatingNode(
  node: ComfyGraphNode, objectInfo: Record<string, unknown> | undefined,
): boolean {
  const nodeDef = objectInfo?.[node.class_type]
  if (isRecord(nodeDef) && Array.isArray(nodeDef['output'])) {
    if (nodeDef['output'].includes('LATENT')) return true
  }
  return /Latent|ToVideo|EmptyImage|ImageToVideo|TextToVideo|Wan|Hunyuan|LTX|MiniMax/iu.test(node.class_type)
}

/** Check whether a linked `width`/`height` source node is a pure size helper (e.g. ResolutionSelector, PrimitiveInt). */
function isPureSizeHelperSource(
  srcNodeId: string, graph: ComfyGraph, objectInfo: Record<string, unknown> | undefined,
): boolean {
  const src = graph[srcNodeId]
  if (src === undefined) return false
  // Reject nodes that compute dimensions from media (e.g. GetImageSize(LoadImage)).
  const nodeDef = objectInfo?.[src.class_type]
  if (isRecord(nodeDef)) {
    const outputs = Array.isArray(nodeDef['output']) ? nodeDef['output'] : []
    if (!outputs.includes('INT')) return false
    const entries = getObjectInfoInputEntries(objectInfo, src.class_type)
    const inputTypes = new Map<string, string>()
    for (const [name, spec] of entries) {
      if (Array.isArray(spec) && typeof spec[0] === 'string') inputTypes.set(name, spec[0])
    }
    for (const [inputName, val] of Object.entries(src.inputs)) {
      if (!isLink(val)) continue
      const t = inputTypes.get(inputName)
      if (t === 'IMAGE' || t === 'VIDEO' || t === 'MASK' || t === 'LATENT' || t === 'AUDIO') return false
    }
    return true
  }
  if (!/ResolutionSelector|Aspect|Size|PrimitiveInt|INTConstant/iu.test(src.class_type)) return false
  return !Object.values(src.inputs).some(v => isLink(v))
}

/** Read integer grid step from `/object_info` input spec (`opts.step`) or from a linked `ResolutionSelector.multiple`. */
function readSizeStep(
  node: ComfyGraphNode,
  inputName: string,
  value: unknown,
  graph: ComfyGraph,
  objectInfo: Record<string, unknown> | undefined,
): number | undefined {
  if (isLink(value)) {
    const src = graph[value[0]]
    const multiple = src?.inputs['multiple']
    if (typeof multiple === 'number' && Number.isInteger(multiple) && multiple > 1) return multiple
  }
  const step = readIntSpec(objectInfo, node.class_type, inputName).step
  return step !== undefined && step > 1 ? step : undefined
}

/** Pre-flight COMBO validation: warn when an unlinked COMBO widget selects an option missing from `/object_info`. */
function validateComboOptions(
  graph: ComfyGraph, objectInfo: Record<string, unknown> | undefined,
): string[] {
  if (objectInfo === undefined) return []
  const warnings: string[] = []
  for (const [nodeId, node] of Object.entries(graph)) {
    const entries = getObjectInfoInputEntries(objectInfo, node.class_type)
    if (entries.length === 0) continue
    const specByName = new Map<string, unknown>(entries)
    for (const [inputName, value] of Object.entries(node.inputs)) {
      if (isLink(value) || typeof value !== 'string' || value.trim() === '') continue
      const spec = specByName.get(inputName)
      if (!Array.isArray(spec) || spec.length === 0) continue
      const opts = isRecord(spec[1]) ? spec[1] : undefined
      // Skip media upload inputs so placeholder filenames (e.g. mecha_dragon_lightning.png) do not false-alarm.
      if (opts?.['image_upload'] === true || opts?.['video_upload'] === true || opts?.['audio_upload'] === true) continue
      let allowed: readonly unknown[] | undefined
      if (Array.isArray(spec[0])) {
        allowed = spec[0]
      } else if (spec[0] === 'COMBO' && Array.isArray(opts?.['options'])) {
        allowed = opts['options']
      }
      if (allowed === undefined) continue
      const isModelSlot = /(?:^|_)(?:ckpt|unet|clip|vae|lora|model|control_net|upscale)_name\d*$/iu.test(inputName)
      if (allowed.length === 0 && !isModelSlot) continue
      if (!allowed.includes(value)) {
        warnings.push(
          `Missing or unavailable option for ${node.class_type}.${inputName} (node ${nodeId}): "${value}" is not installed on the ComfyUI worker.`,
        )
      }
    }
  }
  return warnings
}

/** Check whether every direct downstream input fed by every reference loader is declared optional in `/object_info`. */
function areReferenceSlotsOptional(
  graph: ComfyGraph,
  referenceBindings: readonly ReferenceBinding[],
  objectInfo: Record<string, unknown> | undefined,
): boolean {
  if (objectInfo === undefined || referenceBindings.length === 0) return false
  const loaderNodes = new Set(referenceBindings.flatMap(r => r.targets.map(t => t.node)))
  let sawConsumer = false
  for (const targetNode of Object.values(graph)) {
    const nodeDef = objectInfo[targetNode.class_type]
    const req = isRecord(nodeDef) && isRecord(nodeDef['input']) && isRecord(nodeDef['input']['required'])
      ? nodeDef['input']['required'] : undefined
    const opt = isRecord(nodeDef) && isRecord(nodeDef['input']) && isRecord(nodeDef['input']['optional'])
      ? nodeDef['input']['optional'] : undefined
    for (const [inputName, val] of Object.entries(targetNode.inputs)) {
      if (!isLink(val) || !loaderNodes.has(val[0])) continue
      sawConsumer = true
      const baseName = inputName.split('.')[0] ?? inputName
      const isOptional = (opt !== undefined && (Object.hasOwn(opt, inputName) || Object.hasOwn(opt, baseName)))
        && !(req !== undefined && (Object.hasOwn(req, inputName) || Object.hasOwn(req, baseName)))
      if (!isOptional) return false
    }
  }
  return sawConsumer
}

export function analyzeWorkflow(
  graph: ComfyGraph,
  options?: {
    filename?: string | undefined
    displayName?: string | undefined
    id?: string | undefined
    objectInfo?: Record<string, unknown> | undefined
    nodeReplacements?: Record<string, unknown> | undefined
    uiHints?: UiConversionHints | undefined
  },
): {
  graph: ComfyGraph
  suggested: WorkflowBinding
  warnings: string[]
  missingNodes: string[]
  availableOutputs: AnalyzedOutputCandidate[]
  availableInputs: AnalyzedInputCandidate[]
} {
  const warnings: string[] = []
  const objectInfo = options?.objectInfo
  const nodeReplacements = options?.nodeReplacements
  const uiHints = options?.uiHints
  const missingNodes = objectInfo === undefined ? []
    : [...new Set(
      Object.values(graph)
        .map(n => n.class_type)
        .filter(c => !Object.hasOwn(objectInfo, c) && !(nodeReplacements !== undefined && Object.hasOwn(nodeReplacements, c))),
    )].sort()
  if (missingNodes.length > 0) {
    warnings.push(`Worker is missing custom/built-in nodes: ${missingNodes.join(', ')}.`)
  }
  warnings.push(...validateComboOptions(graph, objectInfo))

  // 1. Discover outputs (Tier 3 `/object_info` `output_node: true` + input types) and unlinked primitive inputs.
  const availableOutputs: AnalyzedOutputCandidate[] = []
  const previewOutputNodes = new Set<string>()
  const availableInputs: AnalyzedInputCandidate[] = []
  for (const [nodeId, node] of Object.entries(graph)) {
    const title = titleOf(node)
    const outSpec = classifyOutputNode(node, objectInfo)
    if (outSpec !== undefined) {
      if (outSpec.isPreview) previewOutputNodes.add(nodeId)
      availableOutputs.push({
        node: nodeId, classType: node.class_type, ...title ? { title } : {},
        field: outSpec.field, modality: outSpec.modality,
      })
    }
    for (const [inputName, value] of Object.entries(node.inputs)) {
      if (isLink(value)) continue
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue
      const info = readObjectInfoInput(objectInfo, node.class_type, inputName, value)
      availableInputs.push({
        node: nodeId, classType: node.class_type, ...title ? { title } : {},
        input: inputName, currentValue: value, ...info,
      })
    }
  }

  // Pick primary output: Tier 1 (`extra.linearData.outputs`) > non-preview by modality (`video > audio > image`) > preview.
  const modalityPriority: Record<ComfyModality, number> = { video: 0, audio: 1, image: 2 }
  const linearOutSet = new Set(uiHints?.linearOutputs ?? [])
  const linearOutput = linearOutSet.size > 0
    ? availableOutputs.find(c => linearOutSet.has(c.node))
    : undefined
  const taggedOutput = availableOutputs.find(c => /^dv:output\b/iu.test(c.title ?? ''))
  const chosenOutput = linearOutput
    ?? taggedOutput
    ?? [...availableOutputs].sort((a, b) => {
      const aPrev = previewOutputNodes.has(a.node) ? 1 : 0
      const bPrev = previewOutputNodes.has(b.node) ? 1 : 0
      if (aPrev !== bPrev) return aPrev - bPrev
      return modalityPriority[a.modality] - modalityPriority[b.modality]
    })[0]
  if (chosenOutput === undefined) {
    throw new Error(
      'Workflow has no media output node (output_node: true). Add a SaveImage, SaveVideo, SaveAudio, or compatible output node.',
    )
  }
  const modality: ComfyModality = chosenOutput.modality

  // 2. Discover loader nodes and semantic inputs.
  const promptTargets: NodeInputTarget[] = []
  const seedTargets: NodeInputTarget[] = []
  const widthTargets: NodeInputTarget[] = []
  const heightTargets: NodeInputTarget[] = []
  const lengthTargets: NodeInputTarget[] = []
  const firstFrameTargets: NodeInputTarget[] = []
  const lastFrameTargets: NodeInputTarget[] = []
  const referenceBindings: ReferenceBinding[] = []
  const extra: Record<string, ExtraParamBinding> = {}

  let defaultWidth: number | undefined
  let defaultHeight: number | undefined
  let defaultLength: number | undefined
  let detectedSizeStep: number | undefined

  // Tier 1 (`extra.linearData.inputs`) & Tier 2 (top-level subgraph exposed inputs).
  const applyExposedInputs = (exposedList: readonly UiExposedInput[]): void => {
    for (const exposed of exposedList) {
      const firstExposedTarget = exposed.targets[0]
      if (firstExposedTarget === undefined) continue
      const key = (exposed.label ?? exposed.name).toLowerCase()
      const rawName = exposed.name.toLowerCase()
      const firstVal = graph[firstExposedTarget.node]?.inputs[firstExposedTarget.input]
      if (typeof firstVal === 'string') {
        if (/negative/iu.test(key) || /negative/iu.test(rawName)) {
          if (extra['negative_prompt'] === undefined) {
            extra['negative_prompt'] = {
              type: 'string', description: 'Negative prompt text.', default: firstVal,
              targets: [...exposed.targets],
            }
          }
        } else if (promptTargets.length === 0
          && (/^(positive_?prompt|prompt|text|caption)$/iu.test(key) || /^(positive_?prompt|prompt|text|caption)$/iu.test(rawName))) {
          promptTargets.push(...exposed.targets)
        }
      } else if (typeof firstVal === 'number') {
        if (seedTargets.length === 0 && (SEED_INPUT_NAMES.has(key) || SEED_INPUT_NAMES.has(rawName))) {
          seedTargets.push(...exposed.targets)
        } else if (Number.isInteger(firstVal) && firstVal > 0) {
          if (widthTargets.length === 0 && (key === 'width' || rawName === 'width')) {
            widthTargets.push(...exposed.targets)
            defaultWidth ??= firstVal
          } else if (heightTargets.length === 0 && (key === 'height' || rawName === 'height')) {
            heightTargets.push(...exposed.targets)
            defaultHeight ??= firstVal
          } else if (lengthTargets.length === 0 && (LENGTH_INPUT_NAMES.has(key) || LENGTH_INPUT_NAMES.has(rawName))) {
            lengthTargets.push(...exposed.targets)
            defaultLength ??= firstVal
          }
        }
      }
    }
  }
  if (uiHints !== undefined) {
    applyExposedInputs(uiHints.linearInputs)
    applyExposedInputs(uiHints.subgraphInputs)
  }
  const hasUiExposedPrompt = promptTargets.length > 0

  const detectedLoaders: Array<{ node: string; input: string; mediaType: 'image' | 'video' | 'audio'; title: string }> = []

  for (const [nodeId, node] of Object.entries(graph)) {
    const title = titleOf(node)
    const lowerTitle = title.toLowerCase()

    // Check explicit dv: tags on node title first.
    if (lowerTitle.startsWith('dv:extra:')) {
      const paramName = title.slice('dv:extra:'.length).trim().toLowerCase().replace(/[^a-z0-9_]+/gu, '_')
      const candidate = availableInputs.find(i => i.node === nodeId)
      if (paramName && candidate !== undefined) {
        extra[paramName] = {
          type: candidate.valueType,
          description: `${candidate.classType}.${candidate.input}`,
          default: candidate.currentValue as string | number | boolean,
          ...candidate.options === undefined ? {} : { values: candidate.options },
          ...candidate.min === undefined ? {} : { min: candidate.min },
          ...candidate.max === undefined ? {} : { max: candidate.max },
          targets: [{ node: nodeId, input: candidate.input }],
        }
      }
      continue
    }

    const loader = classifyLoaderNode(node, objectInfo)
    if (loader !== undefined && !isLink(node.inputs[loader.input])) {
      detectedLoaders.push({ node: nodeId, input: loader.input, mediaType: loader.mediaType, title })
    }

    // Bind width/height/length on LATENT nodes even when linked from pure helpers (ResolutionSelector, ComfyMathExpression).
    const isLatentNode = isLatentAllocatingNode(node, objectInfo)
    if (isLatentNode) {
      for (const [inputName, value] of Object.entries(node.inputs)) {
        const lowerInput = inputName.toLowerCase()
        const isSizeField = lowerInput === 'width' || lowerInput === 'height'
        const isLengthField = LENGTH_INPUT_NAMES.has(lowerInput)
        if (!isSizeField && !isLengthField) continue
        const isLiteralInt = typeof value === 'number' && Number.isInteger(value) && value > 0
        const isSizeHelperLink = isLink(value) && isPureSizeHelperSource(value[0], graph, objectInfo)
        if (!isLiteralInt && !isSizeHelperLink) continue
        if (isLengthField) {
          if (!lengthTargets.some(t => t.node === nodeId && t.input === inputName)) {
            lengthTargets.push({ node: nodeId, input: inputName })
            if (isLiteralInt) defaultLength ??= value
          }
          continue
        }
        const step = readSizeStep(node, inputName, value, graph, objectInfo)
        if (step !== undefined) detectedSizeStep ??= step
        if (lowerInput === 'width' && !widthTargets.some(t => t.node === nodeId && t.input === inputName)) {
          widthTargets.push({ node: nodeId, input: inputName })
          if (isLiteralInt) defaultWidth ??= value
        } else if (lowerInput === 'height' && !heightTargets.some(t => t.node === nodeId && t.input === inputName)) {
          heightTargets.push({ node: nodeId, input: inputName })
          if (isLiteralInt) defaultHeight ??= value
        }
      }
    }

    for (const [inputName, value] of Object.entries(node.inputs)) {
      if (isLink(value)) continue
      const lowerInput = inputName.toLowerCase()

      if (lowerTitle === 'dv:prompt' && typeof value === 'string') {
        promptTargets.push({ node: nodeId, input: inputName })
        continue
      }
      if (lowerTitle === 'dv:seed' && typeof value === 'number') {
        seedTargets.push({ node: nodeId, input: inputName })
        continue
      }
      if (lowerTitle === 'dv:width' && typeof value === 'number') {
        widthTargets.push({ node: nodeId, input: inputName })
        defaultWidth ??= value
        continue
      }
      if (lowerTitle === 'dv:height' && typeof value === 'number') {
        heightTargets.push({ node: nodeId, input: inputName })
        defaultHeight ??= value
        continue
      }
      if (lowerTitle === 'dv:length' && typeof value === 'number') {
        lengthTargets.push({ node: nodeId, input: inputName })
        defaultLength ??= value
        continue
      }

      // Heuristics for prompt & negative prompt (skipped for positive prompt if Tier 1/2 already bound it).
      if (typeof value === 'string' && (PROMPT_INPUT_NAMES.has(lowerInput)
        || (lowerInput === 'value' && node.class_type.startsWith('PrimitiveString')))) {
        if (isNegativeTitle(title)) {
          if (extra['negative_prompt'] === undefined) {
            extra['negative_prompt'] = {
              type: 'string', description: 'Negative prompt text.', default: value,
              targets: [{ node: nodeId, input: inputName }],
            }
          }
        } else if (!hasUiExposedPrompt && (node.class_type.includes('CLIPTextEncode') || node.class_type.includes('Prompt')
          || node.class_type.includes('ToVideo') || node.class_type.includes('Audio')
          || node.class_type.includes('Text') || node.class_type.startsWith('PrimitiveString') || lowerInput === 'prompt')) {
          promptTargets.push({ node: nodeId, input: inputName })
        }
      }

      // Heuristics for seed (only if Tier 1/2 didn't already bind seed).
      if (typeof value === 'number' && SEED_INPUT_NAMES.has(lowerInput)
        && !seedTargets.some(t => t.node === nodeId && t.input === inputName)) {
        seedTargets.push({ node: nodeId, input: inputName })
      }
    }
  }

  // Tier 3: Backward CONDITIONING tracing for raw API JSONs / flat UI JSONs (positive & negative prompts).
  const hasExplicitPrompt = Object.values(graph).some(n => titleOf(n).toLowerCase() === 'dv:prompt')
  const condTraced = (!hasExplicitPrompt && !hasUiExposedPrompt) || extra['negative_prompt'] === undefined
    ? traceConditioningPrompts(graph, objectInfo)
    : { positive: [], negative: [] }
  const firstNeg = condTraced.negative[0]
  if (extra['negative_prompt'] === undefined && firstNeg !== undefined) {
    const negDefault = graph[firstNeg.node]?.inputs[firstNeg.input]
    if (typeof negDefault === 'string') {
      extra['negative_prompt'] = {
        type: 'string', description: 'Negative prompt text.', default: negDefault,
        targets: condTraced.negative,
      }
    }
  }

  // Final positive prompt target resolution: Tier 1/2 > explicit dv:prompt > Tier 3 CONDITIONING trace > heuristic + fan-out.
  let finalPromptTargets: NodeInputTarget[]
  if (hasUiExposedPrompt || hasExplicitPrompt) {
    finalPromptTargets = [...promptTargets]
  } else if (condTraced.positive.length > 0) {
    finalPromptTargets = condTraced.positive
  } else {
    const firstPrompt = promptTargets[0]
    finalPromptTargets = promptTargets.length > 1 && firstPrompt !== undefined ? [firstPrompt] : [...promptTargets]
  }
  const firstTarget = finalPromptTargets[0]
  if (!hasExplicitPrompt && !hasUiExposedPrompt && firstTarget !== undefined) {
    const primaryDefault = graph[firstTarget.node]?.inputs[firstTarget.input]
    if (typeof primaryDefault === 'string' && primaryDefault.trim().length > 0) {
      const seen = new Set(finalPromptTargets.map(t => `${t.node}\0${t.input}`))
      const negSet = new Set((extra['negative_prompt']?.targets ?? []).map(t => `${t.node}\0${t.input}`))
      for (const [nodeId, node] of Object.entries(graph)) {
        if (isNegativeTitle(titleOf(node))) continue
        for (const [inputName, value] of Object.entries(node.inputs)) {
          const key = `${nodeId}\0${inputName}`
          if (value === primaryDefault && !seen.has(key) && !negSet.has(key)) {
            seen.add(key)
            finalPromptTargets.push({ node: nodeId, input: inputName })
          }
        }
      }
    }
  }

  // Infer task & media loader bindings by honoring explicit dv: titles first, then inspecting downstream slots.
  const downstreamTargetsOf = (startNode: string): Array<{ classType: string; input: string }> => {
    const found: Array<{ classType: string; input: string }> = []
    const queue = [startNode]
    const visited = new Set<string>([startNode])
    let hops = 0
    while (queue.length > 0 && hops < 4) {
      hops += 1
      const batch = queue.splice(0)
      for (const current of batch) {
        for (const [targetId, targetNode] of Object.entries(graph)) {
          for (const [inputName, val] of Object.entries(targetNode.inputs)) {
            if (isLink(val) && val[0] === current) {
              found.push({ classType: targetNode.class_type, input: inputName })
              if (!visited.has(targetId)) {
                visited.add(targetId)
                queue.push(targetId)
              }
            }
          }
        }
      }
    }
    return found
  }

  let task: ComfyTask = modality === 'image' ? 't2i' : modality === 'audio' ? 't2a' : 't2v'
  if (modality === 'video' && detectedLoaders.length > 0) {
    for (const loader of detectedLoaders) {
      const lt = loader.title.toLowerCase()
      if (lt === 'dv:first_frame' || (lt.includes('first') && loader.mediaType === 'image')) {
        firstFrameTargets.push({ node: loader.node, input: loader.input })
        continue
      }
      if (lt === 'dv:last_frame' || (lt.includes('last') && loader.mediaType === 'image')) {
        lastFrameTargets.push({ node: loader.node, input: loader.input })
        continue
      }
      if (lt === 'dv:reference') {
        referenceBindings.push({ mediaType: loader.mediaType, targets: [{ node: loader.node, input: loader.input }] })
        continue
      }
      // Inspect downstream input slot names & node types to distinguish ref2v vs first_frame vs last_frame.
      const consumers = downstreamTargetsOf(loader.node)
      if (consumers.some(c => /\bref|reference/iu.test(c.input) || /ref_/iu.test(c.input) || /ReferenceToVideo/iu.test(c.classType))) {
        referenceBindings.push({ mediaType: loader.mediaType, targets: [{ node: loader.node, input: loader.input }] })
      } else if (loader.mediaType === 'image' && consumers.some(c => /first_frame|start_image|init_image/iu.test(c.input))) {
        firstFrameTargets.push({ node: loader.node, input: loader.input })
      } else if (loader.mediaType === 'image' && consumers.some(c => /last_frame|end_image/iu.test(c.input))) {
        lastFrameTargets.push({ node: loader.node, input: loader.input })
      }
    }
    const assignedNodes = new Set([
      ...firstFrameTargets.map(t => t.node), ...lastFrameTargets.map(t => t.node),
      ...referenceBindings.flatMap(r => r.targets.map(t => t.node)),
    ])
    const remaining = detectedLoaders.filter(l => !assignedNodes.has(l.node))
    const [firstRem, secondRem] = remaining
    if (remaining.length === 1 && firstRem !== undefined
      && firstFrameTargets.length === 0 && lastFrameTargets.length === 0 && referenceBindings.length === 0) {
      if (firstRem.mediaType === 'image') {
        firstFrameTargets.push({ node: firstRem.node, input: firstRem.input })
      } else {
        referenceBindings.push({ mediaType: firstRem.mediaType, targets: [{ node: firstRem.node, input: firstRem.input }] })
      }
    } else if (remaining.length === 2 && firstRem !== undefined && secondRem !== undefined
      && firstRem.mediaType === 'image' && secondRem.mediaType === 'image'
      && firstFrameTargets.length === 0 && lastFrameTargets.length === 0 && referenceBindings.length === 0) {
      firstFrameTargets.push({ node: firstRem.node, input: firstRem.input })
      lastFrameTargets.push({ node: secondRem.node, input: secondRem.input })
    } else {
      for (const rem of remaining) {
        referenceBindings.push({ mediaType: rem.mediaType, targets: [{ node: rem.node, input: rem.input }] })
      }
    }

    if (referenceBindings.length === 1 && referenceBindings[0]?.mediaType === 'video'
      && firstFrameTargets.length === 0 && lastFrameTargets.length === 0) {
      task = 'v2v'
    } else if (referenceBindings.length > 0) {
      task = 'ref2v'
    } else if (firstFrameTargets.length > 0 && lastFrameTargets.length > 0) {
      task = 'fl2v'
    } else if (firstFrameTargets.length > 0) {
      task = 'i2v'
    } else if (lastFrameTargets.length > 0) {
      task = 'l2v'
    }
  } else if (modality !== 'video' && detectedLoaders.length > 0) {
    warnings.push(`Only ${task} is supported for ${modality} workflows right now; detected loader nodes will keep their baked-in defaults.`)
  }

  if (finalPromptTargets.length === 0) {
    warnings.push('No prompt text input was detected automatically. Bind a prompt input if this workflow uses text prompts.')
  }

  const rawName = options?.displayName?.trim()
    || (options?.filename ? options.filename.replace(/\.(?:api\.)?json$/iu, '').replace(/\.png$/iu, '') : 'ComfyUI Workflow')
  const id = options?.id ? slugifyWorkflowId(options.id) : slugifyWorkflowId(rawName)
  const fps = findFps(graph)

  const minReferences: 0 | 1 | undefined = task === 'ref2v' && referenceBindings.length > 0
    ? (areReferenceSlotsOptional(graph, referenceBindings, objectInfo) ? 0 : 1)
    : undefined

  const suggested: WorkflowBinding = {
    id,
    displayName: `${rawName} (ComfyUI)`,
    description: modality === 'video'
      ? `${rawName} on ComfyUI generates a video (${task}) using a user-configured ComfyUI workflow.`
      : modality === 'image'
        ? `${rawName} on ComfyUI generates an image from a text prompt using a user-configured ComfyUI workflow.`
        : `${rawName} on ComfyUI generates an audio clip from a text prompt using a user-configured ComfyUI workflow.`,
    modality,
    task,
    ...minReferences === undefined ? {} : { minReferences },
    inputs: {
      ...finalPromptTargets.length > 0 ? { prompt: finalPromptTargets } : {},
      ...seedTargets.length > 0 ? { seed: seedTargets } : {},
      ...widthTargets.length > 0 ? { frameWidth: widthTargets } : {},
      ...heightTargets.length > 0 ? { frameHeight: heightTargets } : {},
      ...modality === 'video' && lengthTargets.length > 0 ? { numFrames: lengthTargets } : {},
      ...firstFrameTargets.length > 0 ? { firstFrame: firstFrameTargets } : {},
      ...lastFrameTargets.length > 0 ? { lastFrame: lastFrameTargets } : {},
      ...referenceBindings.length > 0 ? { references: referenceBindings } : {},
    },
    ...Object.keys(extra).length > 0 ? { extra } : {},
    output: { node: chosenOutput.node, field: chosenOutput.field },
  }

  if (modality === 'video') {
    const bindsSize = widthTargets.length > 0 && heightTargets.length > 0
    const firstW = widthTargets[0]
    const firstH = heightTargets[0]
    const wNode = firstW === undefined ? undefined : graph[firstW.node]
    const hNode = firstH === undefined ? undefined : graph[firstH.node]
    const wSpec = firstW !== undefined && wNode !== undefined
      ? readIntSpec(objectInfo, wNode.class_type, firstW.input) : {}
    const hSpec = firstH !== undefined && hNode !== undefined
      ? readIntSpec(objectInfo, hNode.class_type, firstH.input) : {}
    const effWidth = defaultWidth ?? wSpec.default
    const effHeight = defaultHeight ?? hSpec.default
    if (effWidth !== undefined && effHeight !== undefined) {
      suggested.resolution = resolutionLabel(effWidth, effHeight)
      if (bindsSize) {
        const grid = detectedSizeStep ?? wSpec.step ?? hSpec.step ?? 16
        suggested.frameSizes = buildVideoFrameSizes(
          effWidth, effHeight, grid,
          wSpec.min ?? grid, wSpec.max ?? 16384,
          hSpec.min ?? grid, hSpec.max ?? 16384,
        )
      } else {
        const ratio = aspectLabel(effWidth, effHeight)
        suggested.frameSizes = { [ratio]: { width: effWidth, height: effHeight } }
      }
    }
    const firstLen = lengthTargets[0]
    const lenNode = firstLen === undefined ? undefined : graph[firstLen.node]
    const lenSpec = firstLen !== undefined && lenNode !== undefined
      ? readIntSpec(objectInfo, lenNode.class_type, firstLen.input) : {}
    const effLength = defaultLength ?? lenSpec.default
    if (effLength !== undefined && lengthTargets.length > 0) {
      suggested.numFramesByDurationSec = buildVideoNumFramesByDuration(effLength, fps, lenSpec, 10)
    } else {
      suggested.defaultDurationSec = effLength !== undefined ? Math.max(1, Math.round(effLength / fps)) : 5
    }
  } else if (modality === 'image') {
    if (defaultWidth !== undefined && defaultHeight !== undefined) {
      suggested.defaultImageSize = { width: defaultWidth, height: defaultHeight }
    }
    if (detectedSizeStep !== undefined && widthTargets.length > 0 && heightTargets.length > 0) {
      suggested.sizeStep = detectedSizeStep
    }
  }

  return { graph, suggested, warnings, missingNodes, availableOutputs, availableInputs }
}
