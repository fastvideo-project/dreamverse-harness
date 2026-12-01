/** Generic workflow binding, validation, media normalization, and ModelEntry factory for ComfyUI workflows. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { AudioRequest, GeneratedAudio } from '@dv/audio-generate'
import type { GeneratedImage, ImageRequest } from '@dv/image-generate'
import type { ModelEntry, RenderModelFacts, RenderRequest, RenderStreamEvent, TaskOfPrimitive } from '@dv/models'
import { replacePromptCitations, type AssetId } from '@dv/project'
import type { ComfyClient } from './client.ts'
import { builtInWorkflows, type StoredWorkflow } from './store.ts'
import type { ComfyGraph, ComfyVideoTask, ExtraParamBinding, NodeInputTarget, WorkflowBinding } from './types.ts'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
}

function patchTargets(graph: ComfyGraph, targets: readonly NodeInputTarget[] | undefined, value: unknown): void {
  if (targets === undefined) return
  for (const { node, input } of targets) {
    const target = graph[node]?.inputs
    if (target === undefined || !Object.hasOwn(target, input)) {
      throw new Error(`ComfyUI workflow is missing input ${node}.${input}.`)
    }
    target[input] = value
  }
}

/** Values resolved for one ComfyUI graph execution. */
export interface BoundValues {
  prompt?: string | undefined
  seed?: number | undefined
  frameWidth?: number | undefined
  frameHeight?: number | undefined
  numFrames?: number | undefined
  firstFramePath?: string | undefined
  lastFramePath?: string | undefined
  referencePaths?: readonly string[] | undefined
  extra?: Readonly<Record<string, unknown>> | undefined
}

/** Clone a ComfyUI API graph and apply every bound input and extra parameter. */
export function bindGraph(graph: ComfyGraph, binding: WorkflowBinding, values: BoundValues): ComfyGraph {
  const copy: ComfyGraph = structuredClone(graph)
  if (values.prompt !== undefined) patchTargets(copy, binding.inputs.prompt, values.prompt)
  if (values.seed !== undefined) patchTargets(copy, binding.inputs.seed, values.seed)
  if (values.frameWidth !== undefined) patchTargets(copy, binding.inputs.frameWidth, values.frameWidth)
  if (values.frameHeight !== undefined) patchTargets(copy, binding.inputs.frameHeight, values.frameHeight)
  if (values.numFrames !== undefined) patchTargets(copy, binding.inputs.numFrames, values.numFrames)
  if (values.firstFramePath !== undefined) patchTargets(copy, binding.inputs.firstFrame, values.firstFramePath)
  if (values.lastFramePath !== undefined) patchTargets(copy, binding.inputs.lastFrame, values.lastFramePath)
  if (binding.inputs.references !== undefined) {
    const supplied = values.referencePaths ?? []
    const unusedLoaderNodes = new Set<string>()
    for (const [index, slot] of binding.inputs.references.entries()) {
      const path = supplied[index]
      if (path !== undefined) {
        patchTargets(copy, slot.targets, path)
      } else {
        for (const target of slot.targets) unusedLoaderNodes.add(target.node)
      }
    }
    if (unusedLoaderNodes.size > 0) {
      // Unlink downstream inputs pointing at unused reference loaders and drop those loader nodes so ComfyUI
      // never tries to load stale placeholder filenames (e.g. mecha_dragon_lightning.png).
      const pruned: ComfyGraph = {}
      for (const [nodeId, node] of Object.entries(copy)) {
        if (unusedLoaderNodes.has(nodeId)) continue
        const nextInputs: Record<string, unknown> = {}
        for (const [inputName, val] of Object.entries(node.inputs)) {
          if (Array.isArray(val) && val.length === 2 && typeof val[0] === 'string' && unusedLoaderNodes.has(val[0])) {
            continue
          }
          nextInputs[inputName] = val
        }
        pruned[nodeId] = { ...node, inputs: nextInputs }
      }
      if (values.extra !== undefined && binding.extra !== undefined) {
        for (const [key, spec] of Object.entries(binding.extra)) {
          if (Object.hasOwn(values.extra, key) && values.extra[key] !== undefined) {
            patchTargets(pruned, spec.targets, values.extra[key])
          }
        }
      }
      return pruned
    }
  }
  if (values.extra !== undefined && binding.extra !== undefined) {
    for (const [key, spec] of Object.entries(binding.extra)) {
      if (Object.hasOwn(values.extra, key) && values.extra[key] !== undefined) {
        patchTargets(copy, spec.targets, values.extra[key])
      }
    }
  }
  return copy
}

/** Validate `request.extra` against a workflow's declared extra parameters. */
export function validateExtra(binding: WorkflowBinding, extra: Record<string, unknown>): string[] {
  const problems: string[] = []
  const declared = binding.extra ?? {}
  const declaredKeys = Object.keys(declared)
  const suppliedKeys = Object.keys(extra)
  if (declaredKeys.length === 0) {
    if (suppliedKeys.length > 0) {
      problems.push(`This workflow accepts no extra parameters. Remove ${suppliedKeys.join(', ')}.`)
    }
    return problems
  }
  for (const key of suppliedKeys) {
    if (!Object.hasOwn(declared, key)) {
      problems.push(`Workflow ${binding.displayName} takes no extra parameter ${key}.`)
    }
  }
  for (const [key, spec] of Object.entries(declared)) {
    const value = extra[key]
    if (value === undefined) {
      if (spec.required === true) problems.push(`extra.${key} is required.`)
      continue
    }
    if (spec.type === 'string' && typeof value !== 'string') {
      problems.push(`extra.${key} must be a string.`)
      continue
    }
    if (spec.type === 'boolean' && typeof value !== 'boolean') {
      problems.push(`extra.${key} must be a boolean.`)
      continue
    }
    if (spec.type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
      problems.push(`extra.${key} must be an integer.`)
      continue
    }
    if (spec.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      problems.push(`extra.${key} must be a finite number.`)
      continue
    }
    if (spec.values !== undefined && spec.values.length > 0 && !spec.values.some(choice => choice === value)) {
      problems.push(`Choose extra.${key} from ${spec.values.join(', ')}.`)
    }
    if (typeof value === 'number') {
      if (spec.min !== undefined && value < spec.min) problems.push(`extra.${key} must be at least ${spec.min}.`)
      if (spec.max !== undefined && value > spec.max) problems.push(`extra.${key} must be at most ${spec.max}.`)
    }
  }
  return problems
}

function schemaExtra(binding: WorkflowBinding): Record<string, JsonValue> {
  const declared = binding.extra ?? {}
  return Object.fromEntries(Object.entries(declared).map(([key, spec]: [string, ExtraParamBinding]) => [key, {
    type: spec.type,
    ...spec.description === undefined ? {} : { description: spec.description },
    ...spec.required === true ? { required: true } : {},
    ...spec.default === undefined ? {} : { default: spec.default },
    ...spec.values === undefined ? {} : { values: [...spec.values] },
    ...spec.min === undefined ? {} : { min: spec.min },
    ...spec.max === undefined ? {} : { max: spec.max },
  }]))
}

/** Build `RenderModelFacts` for a video workflow binding. */
export function videoModelFacts(binding: WorkflowBinding): RenderModelFacts {
  const resolution = binding.resolution ?? 'default'
  const frameEntries = Object.entries(binding.frameSizes ?? {})
  const aspectRatios = frameEntries.length > 0 ? frameEntries.map(([ratio]) => ratio) : ['16:9']
  const frameSizes = frameEntries.length > 0
    ? Object.fromEntries(frameEntries.map(([ratio, size]) => [ratio, { [resolution]: [size.width, size.height] as [number, number] }]))
    : undefined
  const numFramesEntries = Object.entries(binding.numFramesByDurationSec ?? {})
  if (numFramesEntries.length > 0) {
    const durations = numFramesEntries.map(([sec]) => Number(sec))
    return {
      modelId: binding.modelId ?? binding.id,
      aspectRatios,
      resolutions: [resolution],
      ...frameSizes === undefined ? {} : { frameSizes },
      minDurationSec: Math.min(...durations),
      maxDurationSec: Math.max(...durations),
      numFramesByDurationSec: { ...binding.numFramesByDurationSec },
    }
  }
  const durationsSec = binding.durationsSec !== undefined && binding.durationsSec.length > 0
    ? [...binding.durationsSec]
    : [binding.defaultDurationSec ?? 5]
  return {
    modelId: binding.modelId ?? binding.id,
    aspectRatios,
    resolutions: [resolution],
    ...frameSizes === undefined ? {} : { frameSizes },
    minDurationSec: Math.min(...durationsSec),
    maxDurationSec: Math.max(...durationsSec),
    durationsSec,
  }
}

function videoTaskInputs(binding: WorkflowBinding): Record<string, JsonValue> {
  const frame = { min: 1, max: 1, media_types: { image: { max: 1 } } }
  switch (binding.task) {
    case 't2v':
      return {}
    case 'i2v':
      return { first_frame: frame }
    case 'l2v':
      return { last_frame: frame }
    case 'fl2v':
      return { first_frame: frame, last_frame: frame }
    case 'v2v':
      return { reference: { min: 1, max: 1, media_types: { video: { max: 1 } } } }
    case 'ref2v': {
      const refs = binding.inputs.references ?? []
      const counts: Record<string, { max: number }> = {}
      for (const ref of refs) {
        counts[ref.mediaType] = { max: (counts[ref.mediaType]?.max ?? 0) + 1 }
      }
      return {
        reference: { min: binding.minReferences ?? 1, max: refs.length, media_types: counts },
        ...binding.inputs.firstFrame !== undefined ? { first_frame: { min: 0, max: 1, media_types: { image: { max: 1 } } } } : {},
        ...binding.inputs.lastFrame !== undefined ? { last_frame: { min: 0, max: 1, media_types: { image: { max: 1 } } } } : {},
      }
    }
    default:
      return {}
  }
}

/** Validate a video `RenderRequest` against a ComfyUI workflow binding. */
export function videoRequestProblems(
  binding: WorkflowBinding,
  request: RenderRequest,
  mediaTypeOf?: (asset: AssetId) => string,
): string[] {
  const problems: string[] = []
  if (!request.prompt.trim()) problems.push('A non-blank prompt is required.')
  const task = binding.task as ComfyVideoTask
  if (task === 't2v') {
    if (request.references.length > 0 || request.firstFrame !== null || request.lastFrame !== null) {
      problems.push('This text-to-video workflow accepts a prompt with no media inputs.')
    }
  } else if (task === 'i2v') {
    if (request.firstFrame === null) problems.push('This image-to-video workflow requires a first_frame image.')
    if (request.lastFrame !== null || request.references.length > 0) {
      problems.push('This image-to-video workflow accepts only a first_frame image.')
    }
    if (request.firstFrame !== null && mediaTypeOf !== undefined && mediaTypeOf(request.firstFrame) !== 'image') {
      problems.push('first_frame must be an image asset.')
    }
  } else if (task === 'l2v') {
    if (request.lastFrame === null) problems.push('This last-frame workflow requires a last_frame image.')
    if (request.firstFrame !== null || request.references.length > 0) {
      problems.push('This last-frame workflow accepts only a last_frame image.')
    }
    if (request.lastFrame !== null && mediaTypeOf !== undefined && mediaTypeOf(request.lastFrame) !== 'image') {
      problems.push('last_frame must be an image asset.')
    }
  } else if (task === 'fl2v') {
    if (request.firstFrame === null || request.lastFrame === null) {
      problems.push('This first-and-last-frame workflow requires both first_frame and last_frame images.')
    }
    if (request.references.length > 0) problems.push('This workflow accepts no reference media.')
    if (request.firstFrame !== null && mediaTypeOf !== undefined && mediaTypeOf(request.firstFrame) !== 'image') {
      problems.push('first_frame must be an image asset.')
    }
    if (request.lastFrame !== null && mediaTypeOf !== undefined && mediaTypeOf(request.lastFrame) !== 'image') {
      problems.push('last_frame must be an image asset.')
    }
  } else if (task === 'v2v') {
    const firstRef = request.references[0]
    if (request.references.length !== 1 || firstRef === undefined || request.firstFrame !== null || request.lastFrame !== null) {
      problems.push('This video-to-video workflow requires exactly one reference video.')
    } else if (mediaTypeOf !== undefined && mediaTypeOf(firstRef) !== 'video') {
      problems.push('Reference input must be a video asset.')
    }
  } else {
    const slots = binding.inputs.references ?? []
    const minRefs = binding.minReferences ?? 1
    if (request.references.length < minRefs) {
      problems.push(`This workflow requires at least ${minRefs} reference asset(s).`)
    }
    if (request.references.length > slots.length) {
      problems.push(`This workflow accepts at most ${slots.length} reference asset(s).`)
    }
    if (mediaTypeOf !== undefined) {
      for (const [index, asset] of request.references.entries()) {
        const expected = slots[index]?.mediaType
        if (expected !== undefined && mediaTypeOf(asset) !== expected) {
          problems.push(`Reference #${index + 1} must be a ${expected} asset.`)
        }
      }
    }
    if (request.firstFrame !== null && binding.inputs.firstFrame === undefined) {
      problems.push('This workflow does not accept a first_frame input.')
    }
    if (request.lastFrame !== null && binding.inputs.lastFrame === undefined) {
      problems.push('This workflow does not accept a last_frame input.')
    }
  }

  const frameSizes = Object.entries(binding.frameSizes ?? {})
  if (frameSizes.length > 0 && binding.inputs.frameWidth !== undefined && binding.inputs.frameHeight !== undefined) {
    if (!frameSizes.some(([, size]) => size.width === request.frameWidth && size.height === request.frameHeight)) {
      problems.push(`Frame size must be ${frameSizes.map(([, size]) => `${size.width}×${size.height}`).join(' or ')}.`)
    }
  }
  const frameTable = binding.numFramesByDurationSec
  if (frameTable !== undefined && binding.inputs.numFrames !== undefined) {
    const durations = Object.keys(frameTable).map(Number)
    if (!Object.values(frameTable).some(frames => frames === request.numFrames)) {
      problems.push(`Choose a whole-second duration from ${Math.min(...durations)} to ${Math.max(...durations)} seconds.`)
    }
  } else if (binding.durationsSec !== undefined && binding.durationsSec.length > 0 && request.durationSec !== undefined) {
    if (!binding.durationsSec.includes(request.durationSec)) {
      problems.push(`Choose a duration from ${binding.durationsSec.join(', ')} seconds.`)
    }
  }
  if (!Number.isSafeInteger(request.seed) || request.seed < 0) problems.push('Seed must be a nonnegative safe integer.')
  problems.push(...validateExtra(binding, request.extra))
  return problems
}

/** Validate a `t2i` `ImageRequest` against a ComfyUI workflow binding. */
export function imageRequestProblems(binding: WorkflowBinding, request: ImageRequest): string[] {
  const problems: string[] = []
  if (!request.prompt.trim()) problems.push('A non-blank prompt is required.')
  const bindsSize = binding.inputs.frameWidth !== undefined && binding.inputs.frameHeight !== undefined
  if (request.size !== null) {
    if (!bindsSize) {
      problems.push('This ComfyUI image workflow uses a fixed size; omit size.')
    } else if (binding.sizeStep !== undefined
      && (request.size.width % binding.sizeStep !== 0 || request.size.height % binding.sizeStep !== 0)) {
      problems.push(`Image width and height must be multiples of ${binding.sizeStep} pixels.`)
    }
  }
  if (!Number.isSafeInteger(request.seed) || request.seed < 0) problems.push('Seed must be a nonnegative safe integer.')
  problems.push(...validateExtra(binding, request.extra))
  return problems
}

/** Validate a `t2a` `AudioRequest` against a ComfyUI workflow binding. */
export function audioRequestProblems(binding: WorkflowBinding, request: AudioRequest): string[] {
  const problems: string[] = []
  if (!request.prompt.trim()) problems.push('A non-blank prompt is required.')
  problems.push(...validateExtra(binding, request.extra))
  return problems
}

async function toPng(ffmpeg: Context['dvFfmpeg'], bytes: Buffer): Promise<GeneratedImage> {
  let png = bytes
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const dir = await mkdtemp(join(tmpdir(), 'dv-comfyui-img-'))
    try {
      const input = join(dir, 'image')
      await writeFile(input, bytes)
      const [output] = (await ffmpeg.run({
        argv: ['ffmpeg', '-y', '-loglevel', 'error', '-i', '{{in:0}}', '-frames:v', '1', '{{out:frame.png}}'],
        inputs: [input], outputs: ['frame.png'], dir,
      })).outputs
      png = await readFile(output as string)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('ComfyUI returned an image that could not be decoded as PNG.')
  }
  return { bytes: png, mime: 'image/png', width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

async function toWav(ffmpeg: Context['dvFfmpeg'], bytes: Buffer, filename: string): Promise<GeneratedAudio> {
  const dir = await mkdtemp(join(tmpdir(), 'dv-comfyui-aud-'))
  try {
    const ext = extname(filename) || '.wav'
    const input = join(dir, `source${ext}`)
    await writeFile(input, bytes)
    const [output] = (await ffmpeg.run({
      argv: ['ffmpeg', '-y', '-loglevel', 'error', '-i', '{{in:0}}', '-vn', '-c:a', 'pcm_s16le', '{{out:clip.wav}}'],
      inputs: [input], outputs: ['clip.wav'], dir,
    })).outputs
    const { durationSec } = await ffmpeg.probe(output as string)
    if (durationSec === null || durationSec <= 0) throw new Error('ComfyUI returned an empty audio clip.')
    return { bytes: await readFile(output as string), mime: 'audio/wav', durationSec }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function uploadAsset(
  client: ComfyClient, assets: Context['dvAssetPool'], assetId: AssetId, signal?: AbortSignal,
): Promise<string> {
  const meta = assets.get(assetId)
  const filePath = assets.path(assetId)
  const bytes = await readFile(filePath, { signal })
  const ext = MIME_TO_EXT[meta.mime] ?? (extname(filePath).slice(1) || 'bin')
  return await client.uploadInput(bytes, ext, meta.mime, signal)
}

/** Build a DreamVerse `ModelEntry` for any stored ComfyUI workflow (video, image `t2i`, or audio `t2a`). */
export function buildModelEntry(
  stored: StoredWorkflow,
  deps: { client: ComfyClient; assets: Context['dvAssetPool']; ffmpeg: Context['dvFfmpeg'] },
): ModelEntry {
  const { graph, binding } = stored
  const { client, assets, ffmpeg } = deps

  if (binding.modality === 'image') {
    const bindsSize = binding.inputs.frameWidth !== undefined && binding.inputs.frameHeight !== undefined
    const entry: ModelEntry<'t2i'> = {
      modality: 'image', task: 't2i', provider: 'comfyui', model: binding.id,
      displayName: binding.displayName, description: binding.description,
      ...binding.promptSkill === undefined ? {} : { promptSkill: binding.promptSkill },
      async facts() {
        await client.checkReady()
        return { modelId: binding.modelId ?? binding.id }
      },
      async schema() {
        await client.checkReady()
        return {
          size: bindsSize
            ? {
              rule: binding.sizeStep !== undefined
                ? `WIDTHxHEIGHT in pixels, multiples of ${binding.sizeStep}`
                : 'WIDTHxHEIGHT in pixels; omit for workflow default',
              ...binding.defaultImageSize === undefined ? {} : {
                default: `${binding.defaultImageSize.width}x${binding.defaultImageSize.height}`,
              },
            }
            : { rule: 'not accepted; omit size to use the workflow default size' },
          extra: schemaExtra(binding),
          seed_supported: binding.inputs.seed !== undefined,
        }
      },
      validateGenerationRequest(request) {
        return Promise.resolve(imageRequestProblems(binding, request))
      },
      async render(request, signal) {
        const problems = imageRequestProblems(binding, request)
        if (problems.length > 0) throw new Error(problems.join(' '))
        const prompt = replacePromptCitations(request.prompt, c => c.label)
        const bound = bindGraph(graph, binding, {
          prompt,
          seed: request.seed,
          ...request.size === null ? {} : { frameWidth: request.size.width, frameHeight: request.size.height },
          extra: request.extra,
        })
        const artifact = await client.renderArtifact(bound, binding.output, 'image', signal)
        signal?.throwIfAborted()
        return await toPng(ffmpeg, artifact.bytes)
      },
    }
    return entry
  }

  if (binding.modality === 'audio') {
    const entry: ModelEntry<'t2a'> = {
      modality: 'audio', task: 't2a', provider: 'comfyui', model: binding.id,
      displayName: binding.displayName, description: binding.description,
      ...binding.promptSkill === undefined ? {} : { promptSkill: binding.promptSkill },
      async facts() {
        await client.checkReady()
        return { modelId: binding.modelId ?? binding.id }
      },
      async schema() {
        await client.checkReady()
        return { extra: schemaExtra(binding) }
      },
      validateGenerationRequest(request) {
        return Promise.resolve(audioRequestProblems(binding, request))
      },
      async render(request, signal) {
        const problems = audioRequestProblems(binding, request)
        if (problems.length > 0) throw new Error(problems.join(' '))
        const prompt = replacePromptCitations(request.prompt, c => c.label)
        const bound = bindGraph(graph, binding, {
          prompt,
          seed: Math.floor(Math.random() * 2_147_483_647),
          extra: request.extra,
        })
        const artifact = await client.renderArtifact(bound, binding.output, 'audio', signal)
        signal?.throwIfAborted()
        return await toWav(ffmpeg, artifact.bytes, artifact.filename)
      },
    }
    return entry
  }

  const videoTask = binding.task as TaskOfPrimitive<'video'>
  const entry: ModelEntry<TaskOfPrimitive<'video'>> = {
    modality: 'video', task: videoTask, provider: 'comfyui', model: binding.id,
    displayName: binding.displayName, description: binding.description,
    ...binding.promptSkill === undefined ? {} : { promptSkill: binding.promptSkill },
    async facts() {
      await client.checkReady()
      return videoModelFacts(binding)
    },
    async schema() {
      await client.checkReady()
      const facts = videoModelFacts(binding)
      return {
        duration_sec: {
          min: facts.minDurationSec, max: facts.maxDurationSec,
          ...facts.durationsSec === undefined ? {} : { values: facts.durationsSec },
        },
        aspect_ratios: facts.aspectRatios,
        resolutions: facts.resolutions,
        inputs: videoTaskInputs(binding),
        extra: schemaExtra(binding),
      }
    },
    validateGenerationRequest(request) {
      return Promise.resolve(videoRequestProblems(binding, request, id => assets.mediaType(id)))
    },
    async *render(request, signal): AsyncGenerator<RenderStreamEvent> {
      const problems = videoRequestProblems(binding, request, id => assets.mediaType(id))
      if (problems.length > 0) throw new Error(problems.join(' '))
      const firstFramePath = request.firstFrame === null ? undefined : await uploadAsset(client, assets, request.firstFrame, signal)
      const lastFramePath = request.lastFrame === null ? undefined : await uploadAsset(client, assets, request.lastFrame, signal)
      const referencePaths = request.references.length === 0 ? undefined
        : await Promise.all(request.references.map(id => uploadAsset(client, assets, id, signal)))
      const prompt = replacePromptCitations(request.prompt, c => c.label)
      const bound = bindGraph(graph, binding, {
        prompt,
        seed: request.seed,
        frameWidth: request.frameWidth,
        frameHeight: request.frameHeight,
        numFrames: request.numFrames,
        firstFramePath,
        lastFramePath,
        referencePaths,
        extra: request.extra,
      })
      const artifact = await client.renderArtifact(bound, binding.output, 'video', signal)
      const png = await ffmpeg.lastFrame(artifact.bytes)
      signal?.throwIfAborted()
      yield { kind: 'last_frame', png }
      yield { kind: 'video_start', mime: 'video/mp4' }
      yield { kind: 'chunk', bytes: artifact.bytes }
      yield { kind: 'done', timings: {} }
    },
  }
  return entry
}

/** Legacy helper for the curated FastH3 V2 workflow, preserved for direct unit tests. */
export function bindWorkflow(request: RenderRequest): ComfyGraph {
  const fasth3 = builtInWorkflows()[0]
  if (fasth3 === undefined) throw new Error('Built-in FastH3 V2 workflow is missing.')
  return bindGraph(fasth3.graph, fasth3.binding, {
    prompt: request.prompt,
    seed: request.seed,
    frameWidth: request.frameWidth,
    frameHeight: request.frameHeight,
    numFrames: request.numFrames,
  })
}
