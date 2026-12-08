// @vitest-environment jsdom
/**
 * What `@dv/ui-audio-generate` registers through its one `defineGenerationUi` declaration, and the removal of those
 * entries with the plugin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { HistoryRow } from '@dv/ui-history/contract'
import { createRegistry } from '@dv/ui-kit/registries.ts'
import { createDvCanvas } from '../../ui-canvas/src/client/dv-canvas.ts'
import { scriptedFetch } from '../../ui-kit/tests/fixture.client.tsx'
import * as plugin from '../src/client/index.ts'
import { apply as hostApply } from '../src/index.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.lang = ''
})

/** Mount the plugin over the canvas and History registries, with the slots that it fills declared. */
async function mountPlugin() {
  document.documentElement.lang = 'zh-CN'
  // The kit's label sources read `/api/dv/operations` and `/api/dv/tasks`.
  vi.stubGlobal('fetch', scriptedFetch().fetch)
  const runtime = await SlotTestRuntime.create()
  const canvas = createDvCanvas()
  const rows = createRegistry<HistoryRow>(row => [row.match], row => row.match)
  runtime.ctx.provide('dvCanvas', canvas)
  runtime.ctx.provide('dvHistory', { rows })
  await runtime.declare({
    'dv.canvas.card': { kind: 'keyed', scope: 'root' },
    'dv.canvas.editor': { kind: 'keyed', scope: 'root' },
    'tool.call.toolview': { kind: 'keyed', scope: 'session', inject: { hooks: { toolCallArgumentsPartial: () => () => '' } } },
  })
  const handle = await runtime.mount({ inject: [...plugin.inject], apply: plugin.apply })
  return { runtime, canvas, rows, handle }
}

describe('@dv/ui-audio-generate', () => {
  it('exports only inject and apply, and keeps the host Loader entry inert', () => {
    expect(Object.keys(plugin).sort()).toEqual(['apply', 'inject'])
    expect(hostApply).not.toThrow()
  })

  it('draws the audio nodes with its label, palette slot, media sizing and status words', async () => {
    const { runtime, canvas } = await mountPlugin()
    const type = canvas.nodeTypes.getSnapshot().find(entry => entry.id === '@dv/ui-audio-generate')
    const record = { id: 'a1', operation: 'audio.generate', outputs: [] } as never
    const entry = type?.entry({
      id: 'a1', node: { kind: 'audio', name: null, versions: ['a1'], current: 'a1', shown: 'a1', position: { x: 0, y: 0, width: null, height: null } },
      record, state: { assets: [] } as never, operations: [], language: 'zh',
    })
    expect({
      type: type?.type, label: type?.label(), color: type?.color, sizing: entry?.sizing,
      running: type?.status?.running(), failed: type?.status?.failed(),
    }).toEqual({
      type: 'audio', label: '音频', color: 'var(--dv-node-8)',
      sizing: { kind: 'media', defaultSize: { width: 208, height: 72 }, minSize: { width: 104, height: 36 }, aspectRatio: { ratio: 26 / 9, fixedHeight: 0 } },
      running: '生成中…', failed: '生成失败',
    })
    await runtime.dispose()
  })

  it('registers one action and the entries keyed by its type, its tool and its operation, which leave with the plugin', async () => {
    const { runtime, canvas, rows, handle } = await mountPlugin()
    const owned = () => ({
      types: canvas.nodeTypes.getSnapshot().length,
      actions: canvas.actions.getSnapshot().length,
      card: runtime.slots.entries('dv.canvas.card').map(entry => entry.options.key),
      editor: runtime.slots.entries('dv.canvas.editor').map(entry => entry.options.key),
      chat: runtime.slots.entries('tool.call.toolview').map(entry => entry.options.key),
      history: rows.getSnapshot().map(row => row.match),
    })
    expect(owned()).toEqual({ types: 1, actions: 1, card: ['audio'], editor: ['audio'], chat: ['dv_audio_generate'], history: ['audio.generate'] })
    await handle.dispose()
    expect(owned()).toEqual({ types: 0, actions: 0, card: [], editor: [], chat: [], history: [] })
    await runtime.dispose()
  })
})
