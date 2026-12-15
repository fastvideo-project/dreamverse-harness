// @vitest-environment jsdom
/** ComfyUI Settings UI: worker URL check, workflow upload/auto-analysis, saving to composer, and enable/delete controls. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ComfyAnalyzeResult, ComfyGraph, ComfySettings, ComfyWorkflowSummary, WorkflowBinding } from '@dv/comfyui/types'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { apply as hostApply } from '../src/index.ts'
import { apply, inject, ComfyUiPage, type ComfyUiApi } from '../src/client/index.ts'

let language: string
beforeEach(() => { language = document.documentElement.lang; document.documentElement.lang = 'en' })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.documentElement.lang = language })

function settingsForm(): ConfigForm<ComfySettings> {
  const listeners = new Set<() => void>()
  let state: ConfigFormSnapshot<ComfySettings> = {
    status: 'ready', writable: true, mode: 'host', revision: 1, value: { baseUrl: '' }, base: {}, user: {},
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    mutate: async (ops) => {
      const op = ops[0]
      if (op?.op !== 'set') return false
      state = { ...state, value: { ...state.value!, [String(op.path[0])]: op.value } }
      for (const listener of listeners) listener()
      return true
    },
    set: vi.fn(), unset: vi.fn(),
  }
}

const builtIn: ComfyWorkflowSummary = {
  id: 'fasth3-v2',
  displayName: 'FastH3 V2 (ComfyUI)',
  description: 'Built-in FastH3 workflow.',
  modality: 'video',
  task: 't2v',
  builtIn: true,
  enabled: true,
  binding: {
    id: 'fasth3-v2', displayName: 'FastH3 V2 (ComfyUI)', description: 'Built-in FastH3 workflow.',
    modality: 'video', task: 't2v', inputs: {}, output: { node: '92', field: 'images' },
  },
}

const analyzedImage: ComfyAnalyzeResult = {
  graph: {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'hello' } },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0] } },
  },
  suggested: {
    id: 'my-image-flow',
    displayName: 'My Image Flow (ComfyUI)',
    description: 'Generates an image.',
    modality: 'image',
    task: 't2i',
    inputs: { prompt: [{ node: '1', input: 'text' }] },
    output: { node: '2', field: 'images' },
  },
  warnings: [],
  missingNodes: [],
  availableOutputs: [{ node: '2', classType: 'SaveImage', field: 'images', modality: 'image' }],
  availableInputs: [{ node: '1', classType: 'CLIPTextEncode', input: 'text', currentValue: 'hello', valueType: 'string' }],
}

it('saves the ComfyUI worker URL, imports a custom workflow, and toggles/deletes workflows', async () => {
  const savedBaseUrl = ''
  const disabled: string[] = []
  let items: ComfyWorkflowSummary[] = [builtIn]
  const api: ComfyUiApi = {
    status: vi.fn(async (url?: string) => ({
      configured: Boolean(url ?? savedBaseUrl), reachable: Boolean(url ?? savedBaseUrl),
      baseUrl: (url ?? savedBaseUrl) || null, error: null, deviceCount: 2,
    })),
    list: vi.fn(async () => ({
      workflows: items.map(item => ({ ...item, enabled: !disabled.includes(item.id) })),
      baseUrl: savedBaseUrl || null,
      disabledWorkflows: disabled,
    })),
    analyze: vi.fn(async () => analyzedImage),
    save: vi.fn(async (_graph: ComfyGraph, binding: WorkflowBinding) => {
      const saved: ComfyWorkflowSummary = {
        id: binding.id, displayName: binding.displayName, description: binding.description,
        modality: binding.modality, task: binding.task, builtIn: false, enabled: true, binding,
      }
      items = [...items, saved]
      return saved
    }),
    remove: vi.fn(async (id: string) => { items = items.filter(item => item.id !== id) }),
  }

  const form = settingsForm()
  render(<ComfyUiPage api={api} form={form} />)
  await act(async () => {})

  // Connect through a writable host form.
  fireEvent.change(screen.getByLabelText('ComfyUI worker URL'), { target: { value: 'http://127.0.0.1:8188' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save and test connection' }))
  await act(async () => {})
  expect(form.getSnapshot().value?.baseUrl).toBe('http://127.0.0.1:8188')
  expect(screen.getByText('Connected (2 device(s))')).toBeTruthy()

  // Upload workflow JSON -> review read-only modality/task + collapsed Advanced section -> save to composer.
  const file = new File([JSON.stringify(analyzedImage.graph)], 'my-image-flow.json', { type: 'application/json' })
  fireEvent.change(screen.getByLabelText('Choose workflow file (.json / .png)'), { target: { files: [file] } })
  await act(async () => {})
  expect(screen.getByLabelText<HTMLInputElement>('Display name').value).toBe('My Image Flow (ComfyUI)')
  expect(screen.getByText('Modality: Image')).toBeTruthy()
  expect(screen.getByText('Task: t2i')).toBeTruthy()
  expect(screen.queryByLabelText('Modality')).toBeNull()
  expect(screen.queryByLabelText('Task')).toBeNull()
  const advanced = screen.getByText('Advanced (node bindings & extra parameters)').closest('details')
  expect(advanced?.open).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Save and add to composer' }))
  await act(async () => {})
  expect(api.save).toHaveBeenCalledTimes(1)

  const userList = screen.getByRole('list', { name: 'Your workflows' })
  expect(within(userList).getByText('My Image Flow (ComfyUI)')).toBeTruthy()
  expect(within(userList).getByText('image/t2i/comfyui/my-image-flow')).toBeTruthy()

  // Enable and disable through the live Cordis form.
  const builtInList = screen.getByRole('list', { name: 'Built-in workflows' })
  fireEvent.click(within(builtInList).getByRole('button', { name: 'Disable' }))
  await act(async () => {})
  expect(form.getSnapshot().value?.disabledWorkflows).toEqual(['fasth3-v2'])

  fireEvent.click(within(builtInList).getByRole('button', { name: 'Enable' }))
  await act(async () => {})
  expect(form.getSnapshot().value?.disabledWorkflows).toEqual([])

  // Delete user workflow.
  fireEvent.click(within(userList).getByRole('button', { name: 'Delete' }))
  await act(async () => {})
  expect(api.remove).toHaveBeenCalledWith('my-image-flow')
  expect(screen.getByText('No custom workflows uploaded yet.')).toBeTruthy()

  // Drag and drop a workflow file directly onto the dropzone.
  const dropzone = screen.getByRole('button', { name: 'Drop workflow file here or click to browse (.json / .png)' })
  fireEvent.dragOver(dropzone)
  expect(dropzone.getAttribute('data-dragging')).toBe('true')
  fireEvent.drop(dropzone, { dataTransfer: { files: [file] } })
  await act(async () => {})
  expect(dropzone.getAttribute('data-dragging')).toBe('false')
  expect(api.analyze).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText<HTMLInputElement>('Display name').value).toBe('My Image Flow (ComfyUI)')
})

it('registers a live Settings section and releases it when the plugin is disposed', async () => {
  expect(hostApply).not.toThrow()
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const form = settingsForm()
  const get = vi.fn(() => form)
  ctx.provide('configForms', { get } as never)
  const unregister = slots.register({
    name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } },
  } as never, () => null)
  const fiber = ctx.plugin({ inject, apply })
  await fiber.await()
  try {
    const section = slots.entries('settings.section')[0]!
    expect(resolveSlotLabel(section.options.label)).toBe('ComfyUI workflows')
    const props = section.inject!()
    expect(get).toHaveBeenCalledWith('dv-comfyui')
    expect(props.form).toBe(form)
    const api = props.api as ComfyUiApi
    const fetch = vi.fn(async () => Response.json({ workflow: builtIn }))
    vi.stubGlobal('fetch', fetch)
    await api.status()
    await api.status('')
    await api.list()
    const file = new File(['{}'], 'test.json')
    await api.analyze(file)
    await api.analyze(file, 'http://worker')
    expect(await api.save({}, builtIn.binding)).toEqual(builtIn)
    await api.remove('test')
    expect(fetch).toHaveBeenCalledWith('api/dv/comfyui/status', { method: 'POST',
      body: '{"baseUrl":""}', headers: { 'content-type': 'application/json' } })
    expect(fetch).toHaveBeenCalledWith('api/dv/comfyui/workflows/analyze', { method: 'POST', body: expect.any(FormData) as FormData })
    fetch.mockResolvedValueOnce(Response.json({ error: 'Duplicate' }, { status: 409 }))
      .mockResolvedValueOnce(new Response('offline', { status: 503 }))
    await expect(api.list()).rejects.toThrow('Duplicate')
    document.documentElement.lang = 'zh'
    await expect(api.list()).rejects.toThrow('ComfyUI 请求失败。')
  } finally {
    await fiber.dispose()
    expect(slots.entries('settings.section')).toEqual([])
    unregister()
  }
})

function pageApi(): ComfyUiApi {
  return {
    status: vi.fn(async () => ({ configured: true, reachable: true, baseUrl: 'http://worker', error: null })),
    list: vi.fn(async () => ({ workflows: [], baseUrl: null })),
    analyze: vi.fn(async () => analyzedImage), save: vi.fn(), remove: vi.fn(),
  }
}

it('edits inferred bindings, outputs and optional controls before saving', async () => {
  const api = pageApi()
  vi.mocked(api.analyze).mockResolvedValueOnce({
    ...analyzedImage, warnings: ['Review the output'],
    availableOutputs: [...analyzedImage.availableOutputs,
      { node: '3', classType: 'SaveVideo', title: 'Movie', field: 'images', modality: 'video' },
      { node: '4', classType: 'SaveAudio', field: 'audio', modality: 'audio' }],
    availableInputs: [...analyzedImage.availableInputs,
      { node: '2', input: 'seed', title: 'Seed', classType: 'Sampler', valueType: 'integer', currentValue: 1, min: 0, max: 2, options: [1, 2] },
      { node: '2', input: 'cfg', classType: 'Sampler', valueType: 'number', currentValue: 1.1 },
      { node: '2', input: 'name', title: 'Name', classType: 'Sampler', valueType: 'string', currentValue: 'x' }],
  }).mockResolvedValueOnce({ ...analyzedImage, availableInputs: [], availableOutputs: [] })
  vi.mocked(api.save).mockResolvedValue(builtIn)
  render(<ComfyUiPage api={api} form={settingsForm()} />)
  const upload = async () => {
    fireEvent.change(screen.getByLabelText(/Choose workflow/), { target: { files: [new File(['{}'], 'flow.json')] } })
    await act(async () => {})
  }
  await upload()
  expect(screen.getByText('Review the output')).toBeTruthy()
  const edit = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  edit(/Display name/, 'Demo')
  edit(/Description/, 'Test')
  edit(/Workflow ID/, 'demo')
  for (const value of ['2::images', '3::images', '4::audio', '2::images']) edit(/Output node/, value)
  for (const value of ['', '1::text']) edit(/Prompt input binding/, value)
  for (const value of ['2::seed', '']) edit(/Seed input binding/, value)
  for (const label of [/CLIPTextEncode.text/, /Seed.seed/, /CLIPTextEncode.text/]) fireEvent.click(screen.getByLabelText(label))
  fireEvent.click(screen.getByText('Save and add to composer'))
  await act(async () => {})
  expect(vi.mocked(api.save).mock.calls[0]?.[1]).toMatchObject({
    id: 'demo', displayName: 'Demo', description: 'Test', task: 't2i', inputs: analyzedImage.suggested.inputs,
    extra: { seed_2: { values: [1, 2], min: 0, max: 2 } },
  })
  await upload()
  edit(/Output node/, '2::images')
  fireEvent.click(screen.getByText('Cancel'))
  expect(screen.queryByLabelText('Display name')).toBeNull()
})

it('handles disconnect, failed revisions, worker failures and stale responses', async () => {
  const api = pageApi()
  const form = settingsForm()
  vi.mocked(api.list).mockRejectedValueOnce(new Error('stale'))
  const view = render(<ComfyUiPage api={api} form={form} />)
  view.rerender(<ComfyUiPage api={pageApi()} form={form} />)
  vi.mocked(api.list).mockRejectedValueOnce(new Error('list failed'))
  view.rerender(<ComfyUiPage api={api} form={form} />)
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'list failed')
  const save = async () => {
    fireEvent.click(screen.getByText('Save and test connection'))
    await act(async () => {})
  }
  await save()
  expect(screen.getByText('ComfyUI worker disconnected.')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('ComfyUI worker URL'), { target: { value: 'http://offline' } })
  vi.spyOn(form, 'mutate').mockResolvedValueOnce(false)
  await save()
  expect(screen.getByText(/Could not save/)).toBeTruthy()
  for (const error of [null, 'offline']) {
    vi.mocked(api.status).mockResolvedValueOnce({ configured: true, reachable: false, baseUrl: 'http://offline', error })
    await save()
    expect(screen.getByRole('alert').textContent).toContain(error ?? 'unreachable')
  }
  vi.mocked(api.status).mockRejectedValueOnce('unavailable')
  await save()
  expect(screen.getByText('ComfyUI request failed.')).toBeTruthy()
})

it('supports keyboard upload and ignores a second drop during analysis', async () => {
  const api = pageApi()
  const form = settingsForm()

  const initial = { ...form.getSnapshot(), value: undefined, status: 'loading' } as const
  render(<ComfyUiPage api={api} form={{ ...form, getSnapshot: () => initial }} />)
  const zone = screen.getByRole('button', { name: /Drop workflow/ })
  const click = vi.spyOn(screen.getByLabelText(/Choose workflow/), 'click').mockImplementation(() => {})
  fireEvent.click(zone)
  for (const key of ['Enter', ' ', 'Escape']) fireEvent.keyDown(zone, { key })
  expect(click).toHaveBeenCalledTimes(3)
  fireEvent.dragEnter(zone)
  fireEvent.dragOver(zone)
  fireEvent(zone, new MouseEvent('dragleave', { bubbles: true, relatedTarget: zone.firstElementChild }))
  expect(zone.getAttribute('data-dragging')).toBe('true')
  fireEvent.dragLeave(zone)
  expect(zone.getAttribute('data-dragging')).toBe('false')
  fireEvent.drop(zone, { dataTransfer: { files: [] } })
  await act(async () => {})
  const drop = () => fireEvent.drop(zone, { dataTransfer: { files: [new File(['{}'], 'a.json')] } })
  drop()
  drop()
  fireEvent.click(zone)
  await act(async () => {})
  expect(api.analyze).toHaveBeenCalledTimes(1)
  expect(click).toHaveBeenCalledTimes(3)
})

it('shows the saved URL and disabled state when Cordis settings are unavailable', async () => {
  const api = pageApi()
  vi.mocked(api.list).mockResolvedValue({ baseUrl: 'http://worker', workflows: [{ ...builtIn, enabled: false }] })
  const form = settingsForm()
  const state = { ...form.getSnapshot(), status: 'unavailable', value: undefined, writable: false } as const
  render(<ComfyUiPage api={api} form={{ ...form, getSnapshot: () => state }} />)
  expect(await screen.findByText(/read-only/)).toBeTruthy()
  expect(await screen.findByRole('button', { name: 'Enable' })).toHaveProperty('disabled', true)
  expect(screen.getByLabelText('ComfyUI worker URL')).toHaveProperty('value', 'http://worker')
})
