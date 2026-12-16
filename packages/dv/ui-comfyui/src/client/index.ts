/** ComfyUI worker connection and custom workflow library in the DreamVerse Settings shell. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ComfySettings, ComfyWorkflowSummary } from '@dv/comfyui/types'
import { pickText } from '@dv/ui-kit/locale.ts'
import { ComfyUiPage, type ComfyUiApi } from './ComfyUiPage.tsx'

export { ComfyUiPage, type ComfyUiApi, type ComfyUiPageProps, type ComfyWorkflowListResponse } from './ComfyUiPage.tsx'

export const inject = ['slots', 'configForms']

async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`api/dv/comfyui/${path}`, body === undefined ? undefined : {
    method: 'POST',
    ...body instanceof FormData ? { body } : {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    },
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(data?.error || pickText('ComfyUI 请求失败。', 'ComfyUI request failed.'))
  }
  return await response.json() as T
}

const api: ComfyUiApi = {
  status: baseUrl => request('status', baseUrl === undefined ? undefined : { baseUrl }),
  list: () => request('workflows'),
  analyze(file, baseUrl) {
    const form = new FormData()
    form.append('file', file)
    if (baseUrl) form.append('baseUrl', baseUrl)
    return request('workflows/analyze', form)
  },
  async save(graph, binding) {
    return (await request<{ workflow: ComfyWorkflowSummary }>('workflows', { graph, binding })).workflow
  },
  remove: id => request('workflows/delete', { id }),
}

export function apply(ctx: Context): void {
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'dv-comfyui', order: 14,
    label: () => pickText('ComfyUI 工作流', 'ComfyUI workflows'),
    inject: () => ({ api, form: ctx.configForms.get<ComfySettings>('dv-comfyui') }),
  }, ComfyUiPage))
}
