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
import { syncModelEntriesAsync } from '@dv/models'
import { analyzeWorkflow, parseWorkflowUploadWithHints } from './analyze.ts'
import { ComfyClient, clientDefaults } from './client.ts'
import { WorkflowStore, type StoredWorkflow } from './store.ts'
import type { ComfyStatus, ComfyWorkflowSummary } from './types.ts'
import { buildModelEntry } from './workflow.ts'

export type * from './types.ts'
export { analyzeWorkflow, extractPromptFromPng, parseWorkflowUpload, parseWorkflowUploadWithHints, slugifyWorkflowId, validateComfyGraph } from './analyze.ts'
export { ComfyClient } from './client.ts'
export { builtInWorkflows, validateWorkflowBinding, WorkflowStore, WORKFLOW_ID_PATTERN, type StoredWorkflow } from './store.ts'
export { convertUiWorkflowToApi, convertUiWorkflowWithHints, isUiWorkflow, type UiConversionHints, type UiExposedInput } from './ui-convert.ts'
export { audioRequestProblems, bindGraph, bindWorkflow, buildModelEntry, imageRequestProblems, validateExtra, videoModelFacts, videoRequestProblems } from './workflow.ts'

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

/** Deployment and user configuration for ComfyUI workflows. */
export interface Config extends Readonly<typeof clientDefaults> {
  /** Base URL of the running ComfyUI worker, or empty string while unconfigured. */
  baseUrl: Volatile<string>
  /** Directory holding user-uploaded ComfyUI workflows (`<slug>/workflow.json`). */
  workflowsDir?: string
  /** Workflow IDs disabled by the user (applies to both built-in and user workflows). */
  disabledWorkflows: Volatile<string[]>
}

export const Config = z.object({
  baseUrl: z.string().default('').volatile(),
  workflowsDir: z.string(),
  pollIntervalMs: z.natural().min(1).default(clientDefaults.pollIntervalMs),
  requestTimeoutMs: z.natural().min(1).default(clientDefaults.requestTimeoutMs),
  objectInfoTimeoutMs: z.natural().min(1).default(clientDefaults.objectInfoTimeoutMs),
  jobTimeoutMs: z.natural().min(1).default(clientDefaults.jobTimeoutMs),
  disabledWorkflows: z.array(z.string()).default([]).volatile(),
})

export const name = 'dv-comfyui'
export const inject = ['dvModels', 'dvAssetPool', 'dvFfmpeg']

/** Authenticated HTTP route paths served by `@dv/comfyui`. */
export const COMFYUI_ROUTES = {
  status: '/api/dv/comfyui/status',
  workflows: '/api/dv/comfyui/workflows',
  analyze: '/api/dv/comfyui/workflows/analyze',
  deleteWorkflow: '/api/dv/comfyui/workflows/delete',
} as const

function messageOf(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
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
  const baseUrl = () => config.baseUrl.get().trim()
  const summary = ({ id, builtIn, binding }: StoredWorkflow): ComfyWorkflowSummary => ({
    id, builtIn, binding, displayName: binding.displayName, description: binding.description,
    modality: binding.modality, task: binding.task, enabled: !config.disabledWorkflows.get().includes(id),
  })

  // The library can change independently of Cordis, including while a previous disk read is pending.
  let revision = 0
  const { sync } = syncModelEntriesAsync(ctx, {
    label: 'ComfyUI workflows',
    conflict: 'A ComfyUI model with this key is already registered.',
    stamp: () => String(++revision),
    resolve: async () => {
      const url = baseUrl()
      if (!url) return { groups: [], unavailable: [] }
      const client = new ComfyClient(url, config)
      const disabled = new Set(config.disabledWorkflows.get())
      const workflows = await store.list()
      return {
        groups: workflows.filter(w => !disabled.has(w.id)).map(w => ({
          id: w.id, stamp: `${client.url}|${w.stamp}`,
          entries: () => [buildModelEntry(w, { client, assets: ctx.dvAssetPool, ffmpeg: ctx.dvFfmpeg })],
        })),
        unavailable: [],
      }
    },
  })
  await sync()

  const checkStatus = async (rawUrl: string, signal?: AbortSignal): Promise<ComfyStatus> => {
    const trimmed = rawUrl.trim()
    if (!trimmed) {
      return { configured: false, reachable: false, baseUrl: null, error: null }
    }
    const client = new ComfyClient(trimmed, config)
    try {
      const { deviceCount } = await client.checkReady({ fresh: true, signal })
      return { configured: true, reachable: true, baseUrl: client.url, error: null, deviceCount }
    } catch (error) {
      return { configured: true, reachable: false, baseUrl: trimmed, error: messageOf(error) }
    }
  }

  const routes: ConnectionFetchRoute[] = [
    {
      path: COMFYUI_ROUTES.status,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = request.method === 'POST' ? (await readJsonBody(request)).baseUrl : baseUrl()
          if (typeof url !== 'string') throw new Error('A ComfyUI baseUrl string is required.')
          return jsonResponse(await checkStatus(url, request.signal))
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
          let rawUploadBytes: Uint8Array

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
            rawUploadBytes = Buffer.from(typeof body['raw'] === 'string' ? body['raw'] : JSON.stringify(body['graph'] ?? body))
          }
          if (rawUploadBytes.length > MAX_UPLOAD_BYTES) throw new Error('Workflow file exceeds the 16 MB limit.')

          let objectInfo: Record<string, unknown> | undefined
          let nodeReplacements: Record<string, unknown> | undefined
          const targetUrl = (overrideUrl ?? baseUrl()).trim()
          if (targetUrl) {
            try {
              const worker = new ComfyClient(targetUrl, config)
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

          const { graph, uiHints } = parseWorkflowUploadWithHints(rawUploadBytes, filename, objectInfo)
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
          return jsonResponse({
            workflows: (await store.list()).map(summary),
            baseUrl: baseUrl() || null,
            disabledWorkflows: config.disabledWorkflows.get(),
          })
        }
        try {
          const body = await readJsonBody(request)
          const overwrite = body['overwrite'] === true
          const saved = await store.save(body['graph'], body['binding'], { overwrite })
          await sync()
          return jsonResponse({ workflow: summary(saved) }, overwrite ? 200 : 201)
        } catch (error) {
          const msg = messageOf(error)
          return jsonResponse({ error: msg }, /already exists|built-in workflow name/u.test(msg) ? 409 : 400)
        }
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
      connected.effect(() => connected.connection.fetch.register(route), `dvComfyUi ${route.path}`)
    }
  })
}
