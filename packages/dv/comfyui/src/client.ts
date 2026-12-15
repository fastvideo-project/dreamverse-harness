/** Submit an API graph once, upload input media, inspect node metadata, and retrieve saved ComfyUI outputs. */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ComfyModality } from './types.ts'

export const clientDefaults = {
  pollIntervalMs: 1_000,
  requestTimeoutMs: 10_000,
  objectInfoTimeoutMs: 20_000,
  jobTimeoutMs: 30 * 60_000,
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function compactDetail(text: string): string {
  // Trim ComfyUI's giant "not in [ ...200 filenames... ]" combo dump so validation errors stay readable.
  return text.replace(/\s+not in \[[\s\S]*$/u, ' not in [installed options]')
}

function details(value: unknown): string {
  const fields = object(value)
  const raw = [fields?.details, fields?.message].find((field): field is string => typeof field === 'string' && field.length > 0) ?? ''
  return raw ? compactDetail(raw) : ''
}

function formatNodeErrors(nodeErrors: Record<string, unknown> | undefined): string[] {
  return Object.entries(nodeErrors ?? {}).flatMap(([id, node]) => {
    const errors = object(node)?.errors
    return Array.isArray(errors) ? errors.map(error => [details(error), `node ${id}`].filter(Boolean).join(' in ')) : []
  })
}

function rejection(body: string): string {
  try {
    const data = object(JSON.parse(body))
    const nodeDetails = formatNodeErrors(object(data?.node_errors))
    return [details(data?.error), ...nodeDetails].filter(Boolean).join('. ') || body
  } catch {
    return body
  }
}

const MODALITY_EXTENSIONS: Record<ComfyModality, readonly string[]> = {
  video: ['.mp4', '.webm', '.mov', '.mkv', '.gif', '.webp', '.png'],
  image: ['.png', '.jpg', '.jpeg', '.webp'],
  audio: ['.wav', '.flac', '.mp3', '.ogg', '.opus', '.m4a', '.aac'],
}

/** Suffix string `filename_prefix` inputs on save nodes with a short job token so concurrent runs never collide. */
function withUniqueFilenamePrefix(graph: unknown, jobId: string): unknown {
  const rec = object(graph)
  if (rec === undefined) return graph
  const token = jobId.replace(/[^a-z0-9]/giu, '').slice(0, 8)
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [nodeId, rawNode] of Object.entries(rec)) {
    const node = object(rawNode)
    const inputs = object(node?.inputs)
    const prefix = inputs?.filename_prefix
    if (node !== undefined && inputs !== undefined && typeof prefix === 'string' && prefix.length > 0) {
      changed = true
      out[nodeId] = { ...node, inputs: { ...inputs, filename_prefix: `${prefix}_${token}` } }
    } else {
      out[nodeId] = rawNode
    }
  }
  return changed ? out : graph
}

interface SavedFileEntry {
  filename: string
  subfolder: string
  type: string
}

function matchesModality(filename: string, metadata: unknown, modality: ComfyModality): boolean {
  const kind = object(metadata)?.kind
  if (modality === 'video' && kind === 'image' && /\.(webp|png)$/iu.test(filename)) return true
  if (kind === 'image' || kind === 'video' || kind === 'audio') {
    return kind === modality
  }
  const lower = filename.toLowerCase()
  return MODALITY_EXTENSIONS[modality].some(ext => lower.endsWith(ext))
}

function extractSavedFromNodeOutput(
  nodeOutput: Record<string, unknown> | undefined, preferredField: string, modality: ComfyModality,
): SavedFileEntry | undefined {
  if (nodeOutput === undefined) return undefined
  const keys = Object.keys(nodeOutput)
  const orderedKeys = Object.hasOwn(nodeOutput, preferredField)
    ? [preferredField, ...keys.filter(k => k !== preferredField)]
    : keys
  // Some video nodes also save a cover image. Prefer the video when both are present.
  const animations: SavedFileEntry[] = []
  for (const key of orderedKeys) {
    const items = nodeOutput[key]
    if (!Array.isArray(items)) continue
    const matches: SavedFileEntry[] = []
    for (const rawItem of items) {
      const file = object(rawItem)
      if (file === undefined) continue
      if (typeof file.filename !== 'string' || file.filename.length === 0) continue
      const fileType = typeof file.type === 'string' ? file.type : 'output'
      if (fileType === 'temp' || fileType === 'input') continue
      if (!matchesModality(file.filename, file.metadata, modality)) continue
      const subfolder = typeof file.subfolder === 'string' ? file.subfolder : ''
      const candidates = modality === 'video' && /\.(webp|png)$/iu.test(file.filename) ? animations : matches
      candidates.push({ filename: file.filename, subfolder, type: fileType })
    }
    if (matches.length) return matches.length === 1 ? matches[0] : undefined
  }
  return animations.length === 1 ? animations[0] : undefined
}

/** One downloaded output file from ComfyUI `/view`. */
export interface DownloadedOutput {
  bytes: Buffer
  filename: string
  subfolder: string
  contentType: string
}

/** @param baseUrl - the configured URL of the prestarted ComfyUI worker. */
export class ComfyClient {
  private readonly base: URL
  private readyFlight: Promise<{ deviceCount: number }> | null = null

  constructor(baseUrl: string, private readonly options = clientDefaults) {
    const base = URL.parse(baseUrl)
    if (base === null || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('ComfyUI baseUrl must be an HTTP(S) URL without credentials, a query, or a fragment.')
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    this.base = base
  }

  /** Normalized HTTP(S) base URL of the worker. */
  get url(): string {
    return this.base.href
  }

  private async send(route: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    const init: RequestInit = { signal, redirect: 'error', ...(body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }) }
    const response = await fetch(new URL(route, this.base), init).catch((error: unknown) => {
      signal.throwIfAborted()
      throw new Error(`ComfyUI at ${this.base.href} could not be reached (${route}).`, { cause: error })
    })
    if (!response.ok) {
      const message = rejection(await response.text()).trim().slice(0, 1_000)
      throw new Error(`ComfyUI ${route} returned HTTP ${response.status}${message ? `: ${message}` : '.'}`)
    }
    return response
  }

  /**
   * Check `/system_stats` and return the worker's device count.
   * Concurrent calls (such as `dvModels.catalog()` refreshing N workflows in parallel) share one in-flight request.
   * @throws Error when the endpoint is unreachable or does not answer like ComfyUI.
   */
  async checkReady(options?: { fresh?: boolean | undefined; signal?: AbortSignal | undefined }): Promise<{ deviceCount: number }> {
    if (options?.fresh !== true && options?.signal === undefined && this.readyFlight !== null) {
      return await this.readyFlight
    }
    const run = async (): Promise<{ deviceCount: number }> => {
      const timeout = AbortSignal.timeout(this.options.requestTimeoutMs)
      const signal = options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
      const response = await this.send('system_stats', signal)
      const data = object(await response.json())
      if (object(data?.system) === undefined || !Array.isArray(data?.devices)) {
        throw new Error('ComfyUI returned an invalid system status.')
      }
      return { deviceCount: data.devices.length }
    }
    const flight = run()
    if (options?.fresh !== true && options?.signal === undefined) {
      this.readyFlight = flight
      try {
        return await flight
      } finally {
        this.readyFlight = null
      }
    }
    return await flight
  }

  /**
   * Read ComfyUI's `/object_info` catalog of installed node classes and input schemas.
   * @param signal - optional abort signal.
   */
  async objectInfo(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.options.objectInfoTimeoutMs)
    const run = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await this.send('object_info', run)
    const data = object(await response.json())
    if (data === undefined) throw new Error('ComfyUI returned invalid object_info.')
    return data
  }

  /**
   * Best-effort read of ComfyUI `v0.46+` `/node_replacements` map of auto-migrated deprecated node types.
   * Returns `{}` on 404 or older ComfyUI workers so callers can always treat it as optional.
   */
  async nodeReplacements(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.options.requestTimeoutMs)
    const run = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    try {
      const response = await fetch(new URL('node_replacements', this.base), { signal: run, redirect: 'error' })
      if (!response.ok) return {}
      return object(await response.json()) ?? {}
    } catch {
      return {}
    }
  }

  /**
   * Upload a media asset into ComfyUI's `input/dreamverse` folder for loader nodes (`LoadImage`, `LoadVideo`, `LoadAudio`).
   * Uses a content-addressed filename so overlapping or repeated renders never collide.
   * @returns the path relative to ComfyUI's input directory (e.g. `dreamverse/<hash>.png`).
   */
  async uploadInput(bytes: Uint8Array, ext: string, mime: string, signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(this.options.requestTimeoutMs * 3)
    const run = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const cleanExt = ext.replace(/[^a-z0-9]/giu, '').toLowerCase() || 'bin'
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 24)
    const filename = `${digest}.${cleanExt}`
    const form = new FormData()
    const payload = new Uint8Array(bytes.byteLength)
    payload.set(bytes)
    form.append('image', new Blob([payload], { type: mime || 'application/octet-stream' }), filename)
    form.append('type', 'input')
    form.append('subfolder', 'dreamverse')
    form.append('overwrite', 'true')
    const response = await fetch(new URL('upload/image', this.base), {
      method: 'POST', body: form, signal: run, redirect: 'error',
    }).catch((error: unknown) => {
      run.throwIfAborted()
      throw new Error(`ComfyUI at ${this.base.href} could not be reached (upload/image).`, { cause: error })
    })
    if (!response.ok) {
      const message = rejection(await response.text()).trim().slice(0, 1_000)
      throw new Error(`ComfyUI upload/image returned HTTP ${response.status}${message ? `: ${message}` : '.'}`)
    }
    const data = object(await response.json())
    const name = typeof data?.name === 'string' && data.name.length > 0 ? data.name : filename
    const subfolder = typeof data?.subfolder === 'string' ? data.subfolder : 'dreamverse'
    return subfolder ? `${subfolder}/${name}` : name
  }

  /**
   * Submit a bound graph, wait for completion, and download the output file for any modality.
   * @param graph - the bound graph in ComfyUI's API format.
   * @param output - the node and history field that describe its saved artifact.
   * @param modality - expected output modality used to validate the saved filename extension.
   * @param signal - cancels only this render's job.
   */
  async renderArtifact(
    graph: unknown, output: { node: string; field: string }, modality: ComfyModality, signal?: AbortSignal,
  ): Promise<DownloadedOutput> {
    const deadline = AbortSignal.timeout(this.options.jobTimeoutMs)
    const run = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    run.throwIfAborted()
    // ComfyUI 0.36 accepts client-generated job IDs. Keep the ID even if the submit response is lost during abort.
    const id = randomUUID()
    try {
      const preparedGraph = withUniqueFilenamePrefix(graph, id)
      const answer = await this.send('prompt', run, {
        prompt: preparedGraph,
        prompt_id: id,
        partial_execution_targets: [output.node],
      })
      const submitted = object(await answer.json())
      if (submitted?.prompt_id !== id) throw new Error('ComfyUI returned an unexpected prompt ID.')
      const partialErrors = formatNodeErrors(object(submitted.node_errors))
      if (partialErrors.length > 0) {
        throw new Error(`ComfyUI prompt reported node errors: ${partialErrors.join('. ').slice(0, 1_000)}`)
      }
      const saved = await this.waitForOutput(id, output, modality, run)
      const params = new URLSearchParams({ filename: saved.filename, subfolder: saved.subfolder, type: saved.type })
      const downloaded = await this.send(`view?${params}`, run)
      const bytes = Buffer.from(await downloaded.arrayBuffer())
      if (bytes.length === 0) {
        throw new Error(`ComfyUI returned an empty ${modality}.`)
      }
      return { bytes, filename: saved.filename, subfolder: saved.subfolder, contentType: downloaded.headers.get('content-type') ?? '' }
    } catch (error: unknown) {
      if (run.aborted) {
        // Cleanup uses a fresh signal because the caller's signal is already aborted.
        try {
          const cancelSignal = AbortSignal.timeout(this.options.requestTimeoutMs)
          const response = await fetch(new URL(`api/jobs/${id}/cancel`, this.base), {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
            signal: cancelSignal, redirect: 'error',
          })
          await response.body?.cancel()
          if (response.status === 404) {
            const fallback = await fetch(new URL('interrupt', this.base), {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ prompt_id: id }),
              signal: AbortSignal.timeout(this.options.requestTimeoutMs), redirect: 'error',
            })
            await fallback.body?.cancel()
          }
        } catch {
          // Preserve the caller's abort reason even if the server has disconnected.
        }
        signal?.throwIfAborted()
        throw new Error(`ComfyUI did not finish the render within ${this.options.jobTimeoutMs} ms.`, { cause: error })
      }
      throw error
    }
  }

  /**
   * Download the original video or animation. The model entry converts it to MP4.
   * @param graph - the bound graph in ComfyUI's API format.
   * @param output - the node and history field that describe its saved output.
   * @param signal - cancels only this render's job.
   * @returns the downloaded video bytes.
   */
  async render(graph: unknown, output: { node: string; field: string }, signal?: AbortSignal): Promise<Buffer> {
    return (await this.renderArtifact(graph, output, 'video', signal)).bytes
  }

  private async waitForOutput(
    id: string, output: { node: string; field: string }, modality: ComfyModality, signal: AbortSignal,
  ): Promise<SavedFileEntry> {
    for (;;) {
      const history = object(await (await this.send(`history/${id}`, signal)).json())
      if (history === undefined) throw new Error('ComfyUI returned invalid job history.')
      const job = object(history[id])
      if (job !== undefined) {
        const status = object(job.status)
        if (status?.status_str !== 'success') {
          const messages: unknown[] = Array.isArray(status?.messages) ? status.messages : []
          const event = messages.find(message => Array.isArray(message) && message[0] === 'execution_error')
          const failure = Array.isArray(event) ? object(event[1]) : undefined
          const nodeCtx = [
            typeof failure?.node_type === 'string' && failure.node_type ? failure.node_type : '',
            typeof failure?.node_id === 'string' && failure.node_id ? `#${failure.node_id}` : '',
          ].filter(Boolean).join(' ')
          const excMsg = typeof failure?.exception_message === 'string' && failure.exception_message.trim()
            ? failure.exception_message.trim().slice(0, 1_000) : ''
          const detail = [nodeCtx, excMsg].filter(Boolean).join(': ')
          throw new Error(`ComfyUI job ${id} failed${detail ? `: ${detail}` : '.'}`)
        }
        const allOutputs = object(job.outputs)
        const preferred = extractSavedFromNodeOutput(object(allOutputs?.[output.node]), output.field, modality)
        if (preferred !== undefined) return preferred
        // Fallback: if a dynamic node expanded `output.node` into child IDs (`<outputNode>:*`), check those children
        // without ever downloading an artifact from an unrelated node in the graph.
        if (allOutputs !== undefined) {
          const childPrefix = `${output.node}:`
          const fallbackMatches: SavedFileEntry[] = []
          for (const [nodeId, rawNodeOut] of Object.entries(allOutputs)) {
            if (!nodeId.startsWith(childPrefix)) continue
            const found = extractSavedFromNodeOutput(object(rawNodeOut), output.field, modality)
            if (found !== undefined) fallbackMatches.push(found)
          }
          if (fallbackMatches.length === 1) return fallbackMatches[0] as SavedFileEntry
        }
        throw new Error(`ComfyUI job ${id} did not save one ${modality} at output node ${output.node}.`)
      }
      await delay(this.options.pollIntervalMs, undefined, { signal })
    }
  }
}
