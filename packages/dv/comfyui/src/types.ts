/**
 * Browser-safe shared types for `@dv/comfyui`: workflow bindings, analysis results, worker status, and settings.
 * Imports no Node or host-only module so client UI packages can import `@dv/comfyui/types` directly.
 *
 * @module @dv/comfyui/types
 */

/** Output modality registered in the DreamVerse model catalog. */
export type ComfyModality = 'video' | 'image' | 'audio'

/** Video tasks supported by `dv_shot_render`. */
export type ComfyVideoTask = 't2v' | 'i2v' | 'l2v' | 'fl2v' | 'ref2v' | 'v2v'

/** All DreamVerse tasks a ComfyUI workflow can serve (`t2i` for images, `t2a` for audio, full video task set). */
export type ComfyTask = ComfyVideoTask | 't2i' | 't2a'

/** One node input slot in a ComfyUI API-format graph. */
export interface NodeInputTarget {
  node: string
  input: string
}

/** One node in ComfyUI's API-format prompt graph. */
export interface ComfyGraphNode {
  class_type: string
  inputs: Record<string, unknown>
  _meta?: { title?: string }
}

/** A ComfyUI workflow in API format (`POST /prompt` payload). */
export type ComfyGraph = Record<string, ComfyGraphNode>

/** One reference media slot bound to a ComfyUI loader node. */
export interface ReferenceBinding {
  mediaType: 'image' | 'video' | 'audio'
  targets: NodeInputTarget[]
}

/** One extra parameter exposed in `schema().extra` and patched into the graph. */
export interface ExtraParamBinding {
  type: 'string' | 'number' | 'integer' | 'boolean'
  description?: string
  required?: boolean
  default?: string | number | boolean
  values?: ReadonlyArray<string | number>
  min?: number
  max?: number
  targets: NodeInputTarget[]
}

/** Optional runtime prompt skill bundled with a workflow. */
export interface WorkflowPromptSkill {
  name: string
  description: string
  content: string
}

/** Declarative mapping between DreamVerse generation requests and one ComfyUI API-format graph. */
export interface WorkflowBinding {
  /** Model alias in `dvModels` (`video/<task>/comfyui/<id>`). Lowercase letters, digits and hyphens. */
  id: string
  /** Creator-facing name shown in the composer model picker. */
  displayName: string
  /** Model description shown in `dv_models_list` and `dv_models_get`. */
  description: string
  modality: ComfyModality
  task: ComfyTask
  /** Backend model identifier stored in project record reports; defaults to `id`. */
  modelId?: string
  /** Resolution label for video workflows (e.g. `768p`). */
  resolution?: string
  /** Supported frame sizes by aspect ratio for video workflows that bind width and height. */
  frameSizes?: Record<string, { width: number; height: number }>
  /** Exact frame count by duration in whole seconds for video workflows that bind frame count. */
  numFramesByDurationSec?: Record<string, number>
  /** Discrete supported durations in seconds when frame count is not bound. */
  durationsSec?: number[]
  /** Baked-in duration in seconds when a video workflow has fixed duration. */
  defaultDurationSec?: number
  /** Default image dimensions hint for `t2i` workflows. */
  defaultImageSize?: { width: number; height: number }
  /** Optional pixel grid step (e.g. 16 or 32) enforced for `t2i` workflows that bind width and height. */
  sizeStep?: number
  /** Minimum reference assets required for `ref2v` workflows (0 when all downstream ref slots are optional; default 1). */
  minReferences?: 0 | 1
  /** Semantic bindings from DreamVerse request fields to graph node inputs. */
  inputs: {
    prompt?: NodeInputTarget[]
    seed?: NodeInputTarget[]
    frameWidth?: NodeInputTarget[]
    frameHeight?: NodeInputTarget[]
    numFrames?: NodeInputTarget[]
    firstFrame?: NodeInputTarget[]
    lastFrame?: NodeInputTarget[]
    references?: ReferenceBinding[]
  }
  /** Additional user-chosen workflow knobs exposed via `request.extra`. */
  extra?: Record<string, ExtraParamBinding>
  /** The terminal ComfyUI output node and history field (`images`, `gifs`, `audio`, etc.) to download. */
  output: { node: string; field: string }
  /** Optional agent prompting instructions registered while the workflow is active. */
  promptSkill?: WorkflowPromptSkill
}

/** One candidate output node found during graph analysis. */
export interface AnalyzedOutputCandidate {
  node: string
  classType: string
  title?: string
  field: string
  modality: ComfyModality
}

/** One unlinked primitive node input discovered during graph analysis. */
export interface AnalyzedInputCandidate {
  node: string
  classType: string
  title?: string
  input: string
  currentValue: unknown
  valueType: 'string' | 'integer' | 'number' | 'boolean'
  options?: ReadonlyArray<string | number>
  min?: number
  max?: number
}

/** Output of `POST /api/dv/comfyui/workflows/analyze`. */
export interface ComfyAnalyzeResult {
  graph: ComfyGraph
  suggested: WorkflowBinding
  warnings: string[]
  missingNodes: string[]
  availableOutputs: AnalyzedOutputCandidate[]
  availableInputs: AnalyzedInputCandidate[]
}

/** One saved or built-in workflow as listed by `GET /api/dv/comfyui/workflows`. */
export interface ComfyWorkflowSummary {
  id: string
  displayName: string
  description: string
  modality: ComfyModality
  task: ComfyTask
  builtIn: boolean
  enabled: boolean
  binding: WorkflowBinding
}

/** Live reachability of the configured ComfyUI worker. */
export interface ComfyStatus {
  configured: boolean
  reachable: boolean
  baseUrl: string | null
  error: string | null
  deviceCount?: number
}

/** Settings shape edited through `@deepseek-ai/dsh-client-ui-settings`. */
export interface ComfySettings {
  baseUrl: string
  workflowsDir?: string
  disabledWorkflows?: string[]
}
