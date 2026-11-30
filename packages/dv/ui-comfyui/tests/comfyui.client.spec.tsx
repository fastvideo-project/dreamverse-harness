// @vitest-environment jsdom
/** ComfyUI Settings UI: worker URL check, workflow upload/auto-analysis, saving to composer, and enable/delete controls. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ComfyAnalyzeResult, ComfyGraph, ComfySettings, ComfyWorkflowSummary, WorkflowBinding } from '@dv/comfyui/types'
import { ComfyUiPage, type ComfyUiApi } from '../src/client/ComfyUiPage.tsx'

let language: string
beforeEach(() => { language = document.documentElement.lang; document.documentElement.lang = 'en' })
afterEach(() => { cleanup(); document.documentElement.lang = language })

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
  let savedBaseUrl = ''
  let disabled: string[] = []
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
    saveSettings: vi.fn(async (patch: Partial<ComfySettings>) => {
      if (patch.baseUrl !== undefined) savedBaseUrl = patch.baseUrl
      if (patch.disabledWorkflows !== undefined) disabled = patch.disabledWorkflows
      return { baseUrl: savedBaseUrl, disabledWorkflows: disabled }
    }),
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

  render(<ComfyUiPage api={api} />)
  await act(async () => {})

  // Connect worker URL (works even over non-loopback/ngrok origins).
  fireEvent.change(screen.getByLabelText('ComfyUI worker URL'), { target: { value: 'http://127.0.0.1:8188' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save and test connection' }))
  await act(async () => {})
  expect(savedBaseUrl).toBe('http://127.0.0.1:8188')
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

  // Disable built-in workflow via backend settings API.
  const builtInList = screen.getByRole('list', { name: 'Built-in workflows' })
  fireEvent.click(within(builtInList).getByRole('button', { name: 'Disable' }))
  await act(async () => {})
  expect(disabled).toEqual(['fasth3-v2'])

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
