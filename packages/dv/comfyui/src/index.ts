/**
 * The ComfyUI provider registers built-in and user-uploaded ComfyUI workflows into DreamVerse's `dvModels` catalog
 * (video, image `t2i`, and audio `t2a`) and exposes Settings API routes for worker checks and workflow management.
 */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import z from '@deepseek-ai/schemastery'
import type {} from '@dv/asset-pool'
import type {} from '@dv/audio-generate'
import type {} from '@dv/ffmpeg'
import type {} from '@dv/image-generate'
import type { ModelEntry } from '@dv/models'
import { analyzeWorkflow, parseWorkflowUploadWithHints, validateComfyGraph } from './analyze.ts'
import { ComfyClient } from './client.ts'
import { WorkflowStore, type StoredWorkflow } from './store.ts'
import type { ComfyStatus, ComfyWorkflowSummary } from './types.ts'
import { convertUiWorkflowWithHints, isUiWorkflow, type UiConversionHints } from './ui-convert.ts'
import { buildModelEntry } from './workflow.ts'

export type * from './types.ts'
export { analyzeWorkflow, extractPromptFromPng, parseWorkflowUpload, parseWorkflowUploadWithHints, slugifyWorkflowId, validateComfyGraph } from './analyze.ts'
export { ComfyClient } from './client.ts'
export { builtInWorkflows, validateWorkflowBinding, WorkflowStore, WORKFLOW_ID_PATTERN, type StoredWorkflow } from './store.ts'
export { convertUiWorkflowToApi, convertUiWorkflowWithHints, isUiWorkflow, type UiConversionHints, type UiExposedInput } from './ui-convert.ts'
export { audioRequestProblems, bindGraph, bindWorkflow, buildModelEntry, imageRequestProblems, validateExtra, videoModelFacts, videoRequestProblems } from './workflow.ts'

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

/** Deployment and user configuration for ComfyUI workflows. */
export interface Config {
  /** Base URL of the running ComfyUI worker, or empty string while unconfigured. */
  baseUrl: Volatile<string>
  /** Directory holding user-uploaded ComfyUI workflows (`<slug>/{workflow.api.json, manifest.json}`). */
  workflowsDir?: string
  /** Workflow IDs disabled by the user (applies to both built-in and user workflows). */
  disabledWorkflows: Volatile<string[]>
}

export const Config = z.object({
  baseUrl: z.string().default('').volatile(),
  workflowsDir: z.string(),
  disabledWorkflows: z.array(z.string()).default([]).volatile(),
})

export const name = 'dv-comfyui'
export const inject = ['dvModels', 'dvAssetPool', 'dvFfmpeg']

/** Authenticated HTTP route paths served by `@dv/comfyui`. */
export const COMFYUI_ROUTES = {
  status: '/api/dv/comfyui/status',
  settings: '/api/dv/comfyui/settings',
  workflows: '/api/dv/comfyui/workflows',
  analyze: '/api/dv/comfyui/workflows/analyze',
  deleteWorkflow: '/api/dv/comfyui/workflows/delete',
} as const

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  let value: unknown
  try {
    value = await request.json()
  } catch {
    throw new Error('Request body must be valid JSON.')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Request body must be a JSON object.')
  }
  return value as Record<string, unknown>
}

/**
 * Register configured ComfyUI workflows in `dvModels` and expose Settings/workflow management routes.
 * When `baseUrl` is blank, no catalog entry is registered and no network call is made, while routes stay live so
 * the user can configure the worker URL and add workflows without restarting.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const store = new WorkflowStore(config.workflowsDir)
  let disposed = false
  let revision = 0
  const pending = new Set<Promise<void>>()

  // Active client + registered entries tracked per workflow id for clean diffing.
  let activeUrl = ''
  let activeClient: ComfyClient | null = null
  const registered = new Map<string, { stamp: string; entry: ModelEntry; remove: () => void }>()

  const disposeEntry = (id: string): void => {
    const slot = registered.get(id)
    if (slot === undefined) return
    slot.remove()
    registered.delete(id)
  }

  const clearAll = (): void => {
    for (const id of [...registered.keys()]) disposeEntry(id)
  }

  const resolveClient = (rawUrl: string): ComfyClient | null => {
    const trimmed = rawUrl.trim()
    if (!trimmed) return null
    if (activeClient !== null && activeUrl === trimmed) return activeClient
    const client = new ComfyClient(trimmed)
    activeUrl = trimmed
    activeClient = client
    return client
  }

  const effectiveSettings = async (): Promise<{ baseUrl: string; disabledWorkflows: string[] }> => {
    const persisted = await store.readSettings()
    const baseUrl = (persisted.baseUrl ?? config.baseUrl.get()).trim()
    const disabledWorkflows = [...(persisted.disabledWorkflows ?? config.disabledWorkflows.get())]
    return { baseUrl, disabledWorkflows }
  }

  const sync = async (): Promise<void> => {
    const version = ++revision
    const { baseUrl: rawUrl, disabledWorkflows } = await effectiveSettings()
    if (!rawUrl) {
      activeUrl = ''
      activeClient = null
      clearAll()
      return
    }
    const client = resolveClient(rawUrl)
    if (client === null) {
      clearAll()
      return
    }
    const disabled = new Set(disabledWorkflows)
    const workflows = await store.list()
    if (disposed || version !== revision) return

    const desired = new Map<string, { workflow: StoredWorkflow; stamp: string }>()
    for (const workflow of workflows) {
      if (disabled.has(workflow.id)) continue
      desired.set(workflow.id, { workflow, stamp: `${client.url}|${workflow.stamp}` })
    }

    // Dispose removed or changed workflows first.
    for (const [id, slot] of [...registered.entries()]) {
      const next = desired.get(id)
      if (next === undefined || next.stamp !== slot.stamp) disposeEntry(id)
    }

    // Register new or updated workflows.
    for (const [id, { workflow, stamp }] of desired) {
      if (registered.has(id)) continue
      const entry = buildModelEntry(workflow, { client, assets: ctx.dvAssetPool, ffmpeg: ctx.dvFfmpeg })
      const existing = ctx.dvModels.get(entry)
      if (existing !== undefined) {
        ctx.logger('dvComfyUi').warn('skipping workflow %s: model key already registered by another plugin', id)
        continue
      }
      const remove = ctx.dvModels.register(entry)
      registered.set(id, { stamp, entry, remove })
    }
  }

  const triggerSync = (): void => {
    const work = sync().catch((error: unknown) => {
      ctx.logger('dvComfyUi').warn('could not sync ComfyUI workflows: %s', messageOf(error))
    })
    pending.add(work)
    void work.finally(() => { pending.delete(work) })
  }

  ctx.effect(() => async () => {
    disposed = true
    revision++
    await Promise.allSettled([...pending])
    clearAll()
  }, 'dvComfyUi workflows')

  ctx.on('loader/volatile-update', triggerSync)

  const checkStatus = async (rawUrl: string, signal?: AbortSignal): Promise<ComfyStatus> => {
    const trimmed = rawUrl.trim()
    if (!trimmed) {
      return { configured: false, reachable: false, baseUrl: null, error: null }
    }
    let client: ComfyClient
    try {
      client = new ComfyClient(trimmed)
    } catch (error) {
      return { configured: true, reachable: false, baseUrl: trimmed, error: messageOf(error) }
    }
    try {
      const { deviceCount } = await client.checkReady({ fresh: true, signal })
      return { configured: true, reachable: true, baseUrl: client.url, error: null, deviceCount }
    } catch (error) {
      return { configured: true, reachable: false, baseUrl: client.url, error: messageOf(error) }
    }
  }

  const routes: ConnectionFetchRoute[] = [
    {
      path: COMFYUI_ROUTES.status,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'POST') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(request)
          } catch (error) {
            return jsonResponse({ error: messageOf(error) }, 400)
          }
          const url = typeof body['baseUrl'] === 'string' ? body['baseUrl'] : ''
          return jsonResponse(await checkStatus(url, request.signal))
        }
        const { baseUrl } = await effectiveSettings()
        return jsonResponse(await checkStatus(baseUrl, request.signal))
      },
    },
    {
      path: COMFYUI_ROUTES.settings,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'GET') {
          return jsonResponse(await effectiveSettings())
        }
        try {
          const body = await readJsonBody(request)
          const patch: { baseUrl?: string; disabledWorkflows?: string[] } = {}
          if (body['baseUrl'] !== undefined) {
            if (typeof body['baseUrl'] !== 'string') return jsonResponse({ error: 'baseUrl must be a string.' }, 400)
            const trimmed = body['baseUrl'].trim()
            if (trimmed) new ComfyClient(trimmed)
            patch.baseUrl = trimmed
          }
          if (body['disabledWorkflows'] !== undefined) {
            if (!Array.isArray(body['disabledWorkflows']) || !body['disabledWorkflows'].every(v => typeof v === 'string')) {
              return jsonResponse({ error: 'disabledWorkflows must be an array of workflow IDs.' }, 400)
            }
            patch.disabledWorkflows = body['disabledWorkflows']
          }
          await store.writeSettings(patch)
          await sync()
          return jsonResponse(await effectiveSettings())
        } catch (error) {
          return jsonResponse({ error: messageOf(error) }, 400)
        }
      },
    },
    {
      path: COMFYUI_ROUTES.analyze,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const contentType = request.headers.get('content-type') ?? ''
          let filename: string | undefined
          let displayName: string | undefined
          let id: string | undefined
          let overrideUrl: string | undefined
          let rawUploadBytes: Uint8Array | undefined
          let rawJsonCandidate: unknown

          if (contentType.includes('multipart/form-data')) {
            const form = await request.formData()
            const file = form.get('file')
            if (!(file instanceof File)) return jsonResponse({ error: 'Upload a workflow JSON or ComfyUI PNG in the "file" field.' }, 400)
            if (file.size > MAX_UPLOAD_BYTES) return jsonResponse({ error: 'Workflow file exceeds the 16 MB limit.' }, 400)
            filename = file.name
            const rawDisplay = form.get('displayName')
            const rawId = form.get('id')
            const rawBase = form.get('baseUrl')
            if (typeof rawDisplay === 'string' && rawDisplay.trim()) displayName = rawDisplay.trim()
            if (typeof rawId === 'string' && rawId.trim()) id = rawId.trim()
            if (typeof rawBase === 'string' && rawBase.trim()) overrideUrl = rawBase.trim()
            rawUploadBytes = new Uint8Array(await file.arrayBuffer())
          } else {
            const body = await readJsonBody(request)
            if (typeof body['filename'] === 'string') filename = body['filename']
            if (typeof body['displayName'] === 'string') displayName = body['displayName']
            if (typeof body['id'] === 'string') id = body['id']
            if (typeof body['baseUrl'] === 'string') overrideUrl = body['baseUrl']
            if (typeof body['raw'] === 'string') {
              rawUploadBytes = Buffer.from(body['raw'], 'utf8')
            } else {
              rawJsonCandidate = body['graph'] ?? body
            }
          }

          let objectInfo: Record<string, unknown> | undefined
          let nodeReplacements: Record<string, unknown> | undefined
          const { baseUrl: currentBaseUrl } = await effectiveSettings()
          const targetUrl = (overrideUrl ?? currentBaseUrl).trim()
          if (targetUrl) {
            try {
              const worker = new ComfyClient(targetUrl)
              const [info, replacements] = await Promise.all([
                worker.objectInfo(request.signal),
                worker.nodeReplacements(request.signal),
              ])
              objectInfo = info
              nodeReplacements = replacements
            } catch {
              // Worker offline or unreachable during import: API JSON/PNG still works via heuristics.
            }
          }

          let graph
          let uiHints: UiConversionHints | undefined
          if (rawUploadBytes !== undefined) {
            const parsed = parseWorkflowUploadWithHints(rawUploadBytes, filename, objectInfo)
            graph = parsed.graph
            uiHints = parsed.uiHints
          } else if (isUiWorkflow(rawJsonCandidate)) {
            if (objectInfo === undefined) {
              throw new Error(
                'This file is in ComfyUI UI workflow format. Connect a running ComfyUI worker so DreamVerse can convert it '
                + 'via /object_info, or use Workflow → Export (API) in ComfyUI.',
              )
            }
            const converted = convertUiWorkflowWithHints(rawJsonCandidate, objectInfo)
            graph = validateComfyGraph(converted.graph)
            uiHints = converted.hints
          } else {
            graph = validateComfyGraph(rawJsonCandidate)
          }

          const result = analyzeWorkflow(graph, { filename, displayName, id, objectInfo, nodeReplacements, uiHints })
          return jsonResponse(result)
        } catch (error) {
          return jsonResponse({ error: messageOf(error) }, 400)
        }
      },
    },
    {
      path: COMFYUI_ROUTES.workflows,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'GET') {
          const { baseUrl, disabledWorkflows } = await effectiveSettings()
          const disabled = new Set(disabledWorkflows)
          const items = await store.list()
          const workflows: ComfyWorkflowSummary[] = items.map(item => ({
            id: item.id,
            displayName: item.binding.displayName,
            description: item.binding.description,
            modality: item.binding.modality,
            task: item.binding.task,
            builtIn: item.builtIn,
            enabled: !disabled.has(item.id),
            binding: item.binding,
          }))
          return jsonResponse({ workflows, baseUrl: baseUrl || null, disabledWorkflows })
        }
        if (request.method === 'POST') {
          try {
            const body = await readJsonBody(request)
            const saved = await store.save(body['graph'], body['binding'], { overwrite: body['overwrite'] === true })
            await sync()
            const { disabledWorkflows } = await effectiveSettings()
            const disabled = new Set(disabledWorkflows)
            const summary: ComfyWorkflowSummary = {
              id: saved.id,
              displayName: saved.binding.displayName,
              description: saved.binding.description,
              modality: saved.binding.modality,
              task: saved.binding.task,
              builtIn: false,
              enabled: !disabled.has(saved.id),
              binding: saved.binding,
            }
            return jsonResponse({ workflow: summary }, body['overwrite'] === true ? 200 : 201)
          } catch (error) {
            const msg = messageOf(error)
            const status = msg.includes('already exists') || msg.includes('built-in workflow name') ? 409 : 400
            return jsonResponse({ error: msg }, status)
          }
        }
        return jsonResponse({ error: 'Method not allowed.' }, 405)
      },
    },
    {
      path: COMFYUI_ROUTES.deleteWorkflow,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonBody(request)
          const id = typeof body['id'] === 'string' ? body['id'] : ''
          await store.delete(id)
          await sync()
          return jsonResponse({ deleted: id })
        } catch (error) {
          const msg = messageOf(error)
          const status = msg.includes('does not exist') ? 404 : 400
          return jsonResponse({ error: msg }, status)
        }
      },
    },
  ]

  ctx.inject(['connection'], (connected) => {
    for (const route of routes) {
      connected.effect(() => {
        const dispose = connected.connection.fetch.register(route)
        return () => { void dispose() }
      }, `dvComfyUi ${route.path}`)
    }
  })

  // Validate an explicit initial URL synchronously if provided, and register available workflows.
  const initialUrl = config.baseUrl.get().trim()
  if (initialUrl) new ComfyClient(initialUrl)
  await sync().catch((error: unknown) => {
    ctx.logger('dvComfyUi').warn('could not register ComfyUI workflows: %s', messageOf(error))
  })
}
