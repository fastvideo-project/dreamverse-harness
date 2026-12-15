/** Persistent disk-backed ComfyUI workflow store alongside built-in curated workflows. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { MODEL_ALIAS_PATTERN } from '@dv/models'
import fasth3Graph from './fasth3-v2.api.json' with { type: 'json' }
import fasth3Manifest from './fasth3-v2.manifest.json' with { type: 'json' }
import { validateComfyGraph } from './analyze.ts'
import type { ComfyGraph, ComfyModality, ComfyTask, NodeInputTarget, WorkflowBinding } from './types.ts'

/** Model alias rule shared with `@dv/models`: 1-120 lowercase letters, digits, hyphens starting with alnum. */
export const WORKFLOW_ID_PATTERN = MODEL_ALIAS_PATTERN

const VALID_MODALITIES = new Set<ComfyModality>(['video', 'image', 'audio'])
const VALID_TASKS: Record<ComfyModality, ReadonlySet<ComfyTask>> = {
  video: new Set<ComfyTask>(['t2v', 'i2v', 'l2v', 'fl2v', 'ref2v', 'v2v']),
  image: new Set<ComfyTask>(['t2i']),
  audio: new Set<ComfyTask>(['t2a']),
}

/** One loaded workflow definition (graph and validated binding). */
export interface StoredWorkflow {
  id: string
  builtIn: boolean
  graph: ComfyGraph
  binding: WorkflowBinding
  /** Content stamp used for change detection during catalog sync. */
  stamp: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateTargets(value: unknown, label: string, graph: ComfyGraph): NodeInputTarget[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of { node, input } targets.`)
  const out: NodeInputTarget[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item['node'] !== 'string' || typeof item['input'] !== 'string') {
      throw new Error(`${label} entries must have string node and input fields.`)
    }
    const targetNode = graph[item['node']]
    if (targetNode === undefined || !Object.hasOwn(targetNode.inputs, item['input'])) {
      throw new Error(`ComfyUI workflow is missing input ${item['node']}.${item['input']}.`)
    }
    out.push({ node: item['node'], input: item['input'] })
  }
  return out.length > 0 ? out : undefined
}

/** Validate a {@link WorkflowBinding} against its {@link ComfyGraph}. */
export function validateWorkflowBinding(raw: unknown, graph: ComfyGraph): WorkflowBinding {
  if (!isRecord(raw)) throw new Error('Workflow binding must be a JSON object.')
  const id = raw['id']
  if (typeof id !== 'string' || !WORKFLOW_ID_PATTERN.test(id)) {
    throw new Error('Workflow id must use 1-120 lowercase letters, numbers, and hyphens, starting with a letter or number.')
  }
  const displayName = typeof raw['displayName'] === 'string' ? raw['displayName'].trim() : ''
  if (!displayName) throw new Error('Workflow displayName is required.')
  const description = typeof raw['description'] === 'string' ? raw['description'].trim() : ''
  if (!description) throw new Error('Workflow description is required.')
  const modality = raw['modality'] as ComfyModality
  if (!VALID_MODALITIES.has(modality)) throw new Error('Workflow modality must be video, image, or audio.')
  const task = raw['task'] as ComfyTask
  if (!VALID_TASKS[modality].has(task)) {
    throw new Error(`Task "${task}" is not supported for modality "${modality}".`)
  }
  if (!isRecord(raw['output']) || typeof raw['output']['node'] !== 'string' || typeof raw['output']['field'] !== 'string'
    || !raw['output']['node'] || !raw['output']['field']) {
    throw new Error('Workflow output must specify node and field.')
  }
  if (!Object.hasOwn(graph, raw['output']['node'])) {
    throw new Error(`Workflow output node "${raw['output']['node']}" does not exist in the graph.`)
  }
  const rawInputs = isRecord(raw['inputs']) ? raw['inputs'] : {}
  const inputs: WorkflowBinding['inputs'] = {}
  for (const key of ['prompt', 'seed', 'frameWidth', 'frameHeight', 'numFrames', 'firstFrame', 'lastFrame'] as const) {
    const targets = validateTargets(rawInputs[key], `inputs.${key}`, graph)
    if (targets) inputs[key] = targets
  }
  if (rawInputs['references'] !== undefined) {
    if (!Array.isArray(rawInputs['references'])) throw new Error('inputs.references must be an array.')
    const refs: NonNullable<WorkflowBinding['inputs']['references']> = []
    for (const ref of rawInputs['references']) {
      if (!isRecord(ref) || !['image', 'video', 'audio'].includes(String(ref['mediaType']))) {
        throw new Error('Each reference binding must specify mediaType (image, video, or audio).')
      }
      const targets = validateTargets(ref['targets'], 'inputs.references.targets', graph)
      if (targets === undefined) throw new Error('Each reference binding needs at least one target.')
      refs.push({ mediaType: ref['mediaType'] as 'image' | 'video' | 'audio', targets })
    }
    if (refs.length > 0) inputs.references = refs
  }
  let extra: WorkflowBinding['extra']
  if (raw['extra'] !== undefined) {
    if (!isRecord(raw['extra'])) throw new Error('Workflow extra must be an object.')
    extra = {}
    for (const [paramName, spec] of Object.entries(raw['extra'])) {
      if (!/^[a-zA-Z0-9_]+$/u.test(paramName)) throw new Error(`Invalid extra parameter name "${paramName}".`)
      if (!isRecord(spec) || !['string', 'number', 'integer', 'boolean'].includes(String(spec['type']))) {
        throw new Error(`Extra parameter "${paramName}" must have type string, number, integer, or boolean.`)
      }
      const targets = validateTargets(spec['targets'], `extra.${paramName}.targets`, graph)
      if (targets === undefined) throw new Error(`Extra parameter "${paramName}" needs at least one target.`)
      extra[paramName] = {
        type: spec['type'] as 'string' | 'number' | 'integer' | 'boolean',
        ...typeof spec['description'] === 'string' ? { description: spec['description'] } : {},
        ...typeof spec['required'] === 'boolean' ? { required: spec['required'] } : {},
        ...typeof spec['default'] === 'string' || typeof spec['default'] === 'number' || typeof spec['default'] === 'boolean'
          ? { default: spec['default'] } : {},
        ...Array.isArray(spec['values']) ? { values: spec['values'].filter((v): v is string | number => typeof v === 'string' || typeof v === 'number') } : {},
        ...typeof spec['min'] === 'number' && Number.isFinite(spec['min']) ? { min: spec['min'] } : {},
        ...typeof spec['max'] === 'number' && Number.isFinite(spec['max']) ? { max: spec['max'] } : {},
        targets,
      }
    }
    if (Object.keys(extra).length === 0) extra = undefined
  }

  let frameSizes: WorkflowBinding['frameSizes']
  if (isRecord(raw['frameSizes'])) {
    frameSizes = {}
    for (const [ratio, size] of Object.entries(raw['frameSizes'])) {
      if (!isRecord(size) || typeof size['width'] !== 'number' || typeof size['height'] !== 'number'
        || !Number.isInteger(size['width']) || !Number.isInteger(size['height']) || size['width'] <= 0 || size['height'] <= 0) {
        throw new Error(`frameSizes["${ratio}"] must have positive integer width and height.`)
      }
      frameSizes[ratio] = { width: size['width'], height: size['height'] }
    }
    if (Object.keys(frameSizes).length === 0) frameSizes = undefined
  }

  let numFramesByDurationSec: WorkflowBinding['numFramesByDurationSec']
  if (isRecord(raw['numFramesByDurationSec'])) {
    numFramesByDurationSec = {}
    for (const [sec, frames] of Object.entries(raw['numFramesByDurationSec'])) {
      if (!/^[1-9]\d*$/u.test(sec) || typeof frames !== 'number' || !Number.isInteger(frames) || frames <= 0) {
        throw new Error(`numFramesByDurationSec["${sec}"] must map a positive integer second to a positive integer frame count.`)
      }
      numFramesByDurationSec[sec] = frames
    }
    if (Object.keys(numFramesByDurationSec).length === 0) numFramesByDurationSec = undefined
  }

  let promptSkill: WorkflowBinding['promptSkill']
  const skill = raw['promptSkill']
  if (skill !== undefined) {
    if (!isRecord(skill) || typeof skill.name !== 'string' || !isSkillName(skill.name)
      || typeof skill.description !== 'string' || !skill.description.trim() || typeof skill.content !== 'string') {
      throw new Error('promptSkill requires a kebab-case name, a nonempty description and text content.')
    }
    promptSkill = { name: skill.name, description: skill.description, content: skill.content }
  }

  const durationsSec = Array.isArray(raw['durationsSec'])
    ? raw['durationsSec'].filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0)
    : undefined

  return {
    id,
    displayName,
    description,
    modality,
    task,
    ...typeof raw['modelId'] === 'string' && raw['modelId'].trim() ? { modelId: raw['modelId'].trim() } : {},
    ...typeof raw['resolution'] === 'string' && raw['resolution'].trim() ? { resolution: raw['resolution'].trim() } : {},
    ...frameSizes === undefined ? {} : { frameSizes },
    ...numFramesByDurationSec === undefined ? {} : { numFramesByDurationSec },
    ...durationsSec !== undefined && durationsSec.length > 0 ? { durationsSec } : {},
    ...typeof raw['defaultDurationSec'] === 'number' && Number.isFinite(raw['defaultDurationSec']) && raw['defaultDurationSec'] > 0
      ? { defaultDurationSec: raw['defaultDurationSec'] } : {},
    ...isRecord(raw['defaultImageSize']) && typeof raw['defaultImageSize']['width'] === 'number'
      && typeof raw['defaultImageSize']['height'] === 'number'
      ? { defaultImageSize: { width: raw['defaultImageSize']['width'], height: raw['defaultImageSize']['height'] } } : {},
    ...typeof raw['sizeStep'] === 'number' && Number.isInteger(raw['sizeStep']) && raw['sizeStep'] > 0
      ? { sizeStep: raw['sizeStep'] } : {},
    ...raw['minReferences'] === 0 || raw['minReferences'] === 1
      ? { minReferences: raw['minReferences'] } : {},
    inputs,
    ...extra === undefined ? {} : { extra },
    output: { node: raw['output']['node'], field: raw['output']['field'] },
    ...promptSkill && { promptSkill },
  }
}

/** Build the curated built-in FastH3 V2 workflow entry in the generic {@link StoredWorkflow} format. */
export function builtInWorkflows(): [StoredWorkflow] {
  const graph = validateComfyGraph(fasth3Graph)
  const binding: WorkflowBinding = {
    id: 'fasth3-v2',
    modelId: fasth3Manifest.modelId,
    displayName: fasth3Manifest.displayName,
    description: 'FastH3 V2 on ComfyUI generates a short video with synchronized sound from a text prompt. '
      + 'Use it for drafts and quick iterations. It accepts no reference media.',
    modality: 'video',
    task: 't2v',
    resolution: fasth3Manifest.resolution,
    frameSizes: fasth3Manifest.frameSizes,
    numFramesByDurationSec: fasth3Manifest.numFramesByDurationSec,
    inputs: {
      prompt: [fasth3Manifest.inputs.prompt],
      seed: [fasth3Manifest.inputs.seed],
      frameWidth: [fasth3Manifest.inputs.frameWidth],
      frameHeight: [fasth3Manifest.inputs.frameHeight],
      numFrames: [fasth3Manifest.inputs.numFrames],
    },
    output: fasth3Manifest.output,
  }
  return [{
    id: binding.id,
    builtIn: true,
    graph,
    binding,
    stamp: `builtin:${JSON.stringify(binding)}`,
  }]
}

function userWorkflow(graph: ComfyGraph, binding: WorkflowBinding): StoredWorkflow {
  const stamp = createHash('sha256').update(JSON.stringify([graph, binding])).digest('hex')
  return { id: binding.id, builtIn: false, graph, binding, stamp }
}

/** Disk-backed user ComfyUI workflow library combined with built-in curated workflows. */
export class WorkflowStore {
  private readonly builtIns: readonly StoredWorkflow[]

  constructor(readonly directory?: string) {
    this.builtIns = builtInWorkflows()
  }

  /** List all built-in and valid user workflows on disk (built-ins first, then user workflows sorted by id). */
  async list(): Promise<StoredWorkflow[]> {
    const builtInIds = new Set(this.builtIns.map(w => w.id))
    const rootDir = this.directory
    if (!rootDir) return [...this.builtIns]
    let entries
    try {
      entries = await readdir(rootDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [...this.builtIns]
      throw error
    }
    const loaded = await Promise.all(entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && WORKFLOW_ID_PATTERN.test(entry.name) && !builtInIds.has(entry.name))
      .map(async (entry): Promise<StoredWorkflow | undefined> => {
        try {
          const dir = join(rootDir, entry.name)
          const files = await readdir(dir)
          // Existing installations can still read a pair exported before atomic single-file saves.
          const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(join(dir, file), 'utf8'))
          const [rawGraph, rawBinding] = files.includes('workflow.json')
            ? await read('workflow.json') as [unknown, unknown]
            : await Promise.all([read('workflow.api.json'), read('manifest.json')])
          const graph = validateComfyGraph(rawGraph)
          const binding = validateWorkflowBinding(rawBinding, graph)
          return binding.id === entry.name ? userWorkflow(graph, binding) : undefined
        } catch {
          return undefined
        }
      }))
    const user = loaded.filter((item): item is StoredWorkflow => item !== undefined).sort((a, b) => a.id.localeCompare(b.id))
    return [...this.builtIns, ...user]
  }

  /** Save or update a user workflow atomically on disk. */
  async save(rawGraph: unknown, rawBinding: unknown, options?: { overwrite?: boolean }): Promise<StoredWorkflow> {
    if (!this.directory) throw new Error('ComfyUI workflow storage directory is not configured.')
    const graph = validateComfyGraph(rawGraph)
    const binding = validateWorkflowBinding(rawBinding, graph)
    if (this.builtIns.some(b => b.id === binding.id)) {
      throw new Error(`"${binding.id}" is a built-in workflow name. Choose a different workflow ID.`)
    }
    await mkdir(this.directory, { recursive: true })
    const targetDir = join(this.directory, binding.id)
    const existing = (await readdir(this.directory, { withFileTypes: true })).find(entry => entry.name === binding.id)
    if (existing && (!options?.overwrite || !existing.isDirectory())) {
      throw new Error(`A workflow named "${binding.id}" already exists.`)
    }
    const staging = await mkdtemp(join(this.directory, '.install-'))
    const file = 'workflow.json'
    try {
      await writeFile(join(staging, file), JSON.stringify([graph, binding]), 'utf8')
      if (existing) await rename(join(staging, file), join(targetDir, file))
      else await rename(staging, targetDir)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    return userWorkflow(graph, binding)
  }

  /** Delete a user workflow by ID. Built-in workflows cannot be deleted. */
  async delete(id: string): Promise<void> {
    if (!this.directory) throw new Error('ComfyUI workflow storage directory is not configured.')
    if (!WORKFLOW_ID_PATTERN.test(id)) throw new Error('Invalid workflow ID.')
    if (this.builtIns.some(b => b.id === id)) throw new Error(`Built-in workflow "${id}" cannot be deleted; disable it instead.`)
    const targetDir = join(this.directory, id)
    const existing = await readdir(targetDir).catch(() => null)
    if (existing === null) throw new Error(`Workflow "${id}" does not exist.`)
    await rm(targetDir, { recursive: true, force: true })
  }
}
