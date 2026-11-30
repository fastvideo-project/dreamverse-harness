/** ComfyUI worker connection and custom workflow library in the DreamVerse Settings shell. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {
  ComfyAnalyzeResult, ComfyGraph, ComfySettings, ComfyStatus, ComfyWorkflowSummary, WorkflowBinding,
} from '@dv/comfyui/types'
import { currentLanguage } from '@dv/ui-kit/locale.ts'
import { ComfyUiPage, type ComfyUiApi, type ComfyWorkflowListResponse } from './ComfyUiPage.tsx'

export { ComfyUiPage, type ComfyUiApi, type ComfyUiPageProps, type ComfyWorkflowListResponse } from './ComfyUiPage.tsx'

export const inject = ['slots']

async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown }
    if (typeof body.error === 'string' && body.error.trim()) return body.error
  } catch { /* ignore non-JSON errors */ }
  return fallback
}

function createApi(): ComfyUiApi {
  return {
    async status(baseUrl?: string): Promise<ComfyStatus> {
      const response = baseUrl === undefined
        ? await fetch('/api/dv/comfyui/status')
        : await fetch('/api/dv/comfyui/status', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl }),
        })
      if (!response.ok) throw new Error(await readError(response, 'Could not check ComfyUI worker status.'))
      return await response.json() as ComfyStatus
    },
    async list(): Promise<ComfyWorkflowListResponse> {
      const response = await fetch('/api/dv/comfyui/workflows')
      if (!response.ok) throw new Error(await readError(response, 'Could not load ComfyUI workflows.'))
      return await response.json() as ComfyWorkflowListResponse
    },
    async saveSettings(patch: Partial<ComfySettings>): Promise<{ baseUrl: string; disabledWorkflows: string[] }> {
      const response = await fetch('/api/dv/comfyui/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
      })
      if (!response.ok) throw new Error(await readError(response, 'Could not save ComfyUI settings.'))
      return await response.json() as { baseUrl: string; disabledWorkflows: string[] }
    },
    async analyze(file: File, baseUrl?: string): Promise<ComfyAnalyzeResult> {
      const form = new FormData()
      form.append('file', file)
      if (baseUrl !== undefined && baseUrl.trim()) form.append('baseUrl', baseUrl.trim())
      const response = await fetch('/api/dv/comfyui/workflows/analyze', { method: 'POST', body: form })
      if (!response.ok) throw new Error(await readError(response, 'Could not analyze ComfyUI workflow.'))
      return await response.json() as ComfyAnalyzeResult
    },
    async save(graph: ComfyGraph, binding: WorkflowBinding, overwrite?: boolean): Promise<ComfyWorkflowSummary> {
      const response = await fetch('/api/dv/comfyui/workflows', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ graph, binding, overwrite: overwrite === true }),
      })
      if (!response.ok) throw new Error(await readError(response, 'Could not save ComfyUI workflow.'))
      const data = await response.json() as { workflow: ComfyWorkflowSummary }
      return data.workflow
    },
    async remove(id: string): Promise<void> {
      const response = await fetch('/api/dv/comfyui/workflows/delete', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }),
      })
      if (!response.ok) throw new Error(await readError(response, 'Could not delete ComfyUI workflow.'))
    },
  }
}

export function apply(ctx: Context): void {
  const api = createApi()
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'dv-comfyui', order: 14,
    label: () => currentLanguage() === 'zh' ? 'ComfyUI 工作流' : 'ComfyUI workflows',
    inject: () => ({ api }),
  }, ComfyUiPage))
}
