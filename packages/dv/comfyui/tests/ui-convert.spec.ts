/** Convert saved ComfyUI widgets, links, and subgraph interfaces using worker schemas. */
import { expect, it } from 'vitest'
import { convertUiWorkflowToApi, convertUiWorkflowWithHints } from '../src/ui-convert.ts'

const info = { Source: { input: {} }, Sink: { input: {} } }

it('resolves named KJNodes connections and direct Set outputs without sending editor controls to the worker', () => {
  const graph = convertUiWorkflowToApi({
    nodes: [
      { id: 1, type: 'Source' },
      { id: 2, type: 'GetNode', widgets_values: ['start_image'] },
      { id: 3, type: 'Sink', inputs: [{ name: 'image', link: 2 }, { name: 'copy', link: 3 }, { name: 'end', link: 4 }] },
      { id: 4, type: 'SetNode', widgets_values: ['start_image'], inputs: [{ name: 'IMAGE', link: 1 }] },
      { id: 5, type: 'Fast Groups Bypasser (rgthree)' },
      { id: 6, type: 'GetNode', widgets_values: ['end_image'] },
    ],
    links: [[1, 1, 1, 4, 0], [2, 2, 0, 3, 0], [3, 4, 0, 3, 1], [4, 6, 0, 3, 2]],
  }, info)
  expect(Object.keys(graph)).toEqual(['1', '3'])
  expect(graph['3']?.inputs).toEqual({ image: ['1', 1], copy: ['1', 1] })
})

it('resolves parent connections in subgraphs and leaves unbound virtual inputs disconnected', () => {
  const graph = convertUiWorkflowToApi({
    nodes: [
      { id: 1, type: 'Source' },
      { id: 2, type: 'SetNode', widgets_values: ['vae'], inputs: [{ name: 'VAE', link: 1 }] },
      { id: 3, type: 'group' },
      { id: 4, type: 'SetNode' },
    ],
    links: [[1, 1, 0, 2, 0]],
    definitions: { subgraphs: [{ id: 'group', nodes: [
      { id: 1, type: 'GetNode', widgets_values: ['vae'] },
      { id: 2, type: 'GetNode', widgets_values: ['image'] },
      { id: 3, type: 'SetNode', widgets_values: ['image'] },
      { id: 4, type: 'GetNode' },
      { id: 5, type: 'Sink', inputs: [{ name: 'vae', link: 1 }, { name: 'image', link: 2 }, { name: 'unused', link: 3 }] },
    ], links: [[1, 1, 0, 5, 0], [2, 2, 0, 5, 1], [3, 4, 0, 5, 2]] }] },
  }, info)
  expect(graph['3:5']?.inputs).toEqual({ vae: ['1', 0] })
})

it('rejects a virtual connection that feeds a subgraph output back into itself', () => {
  expect(() => convertUiWorkflowToApi({
    nodes: [
      { id: 1, type: 'SetNode', widgets_values: ['x'], inputs: [{ name: 'image', link: 1 }] },
      { id: 2, type: 'group' },
      { id: 3, type: 'Sink', inputs: [{ name: 'image', link: 2 }] },
    ],
    links: [[1, 2, 0, 1, 0], [2, 2, 0, 3, 0]],
    definitions: { subgraphs: [{ id: 'group', outputs: [{ name: 'image', linkIds: [1] }],
      nodes: [{ id: 4, type: 'GetNode', widgets_values: ['x'] }], links: [[1, 4, 0, -20, 0]] }] },
  }, info)).toThrow('Cyclic ComfyUI virtual connection')
})

it('skips forceInput sockets and consumes the LTX frame-rate widget before batch size', () => {
  const graph = convertUiWorkflowToApi({
    nodes: [
      { id: 1, type: 'Source' },
      { id: 2, type: 'Sampler', inputs: [{ name: 'prompt', link: 1 }], widgets_values: [30, 5.5] },
      { id: 3, type: 'LTXVEmptyLatentAudio', widgets_values: [97, 25, 1] },
    ],
    links: [[1, 1, 0, 2, 0]],
  }, {
    ...info,
    Sampler: { input: { required: {
      prompt: ['STRING', { forceInput: true }], steps: ['INT', { default: 20 }], cfg: ['FLOAT', { default: 7.5 }],
    } } },
    LTXVEmptyLatentAudio: { input: { required: {
      frames_number: ['INT'], frame_rate: ['FLOAT,INT', { widgetType: 'FLOAT' }], batch_size: ['INT'],
    } } },
  })
  expect(graph['2']?.inputs).toEqual({ prompt: ['1', 0], steps: 30, cfg: 5.5 })
  expect(graph['3']?.inputs).toEqual({ frames_number: 97, frame_rate: 25, batch_size: 1 })
})

it('keeps named overrides, dynamic options, seed controls and defaults in widget order', () => {
  const graph = convertUiWorkflowToApi({
    nodes: [
      { id: 1, type: 'Sampler', widgets_values: [42, 'fixed', 3, 'fast'], widgets_values_named: { steps: 5 } },
      { id: 2, type: 'Sampler', widgets_values: { seed: 7, mode: 'other' } },
    ],
    links: [],
  }, {
    Sampler: {
      input: { optional: {
        steps: ['INT', { default: 10 }], seed: ['INT'], invalid: null,
        mode: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'fast', inputs: { optional: { strength: ['FLOAT', { default: 0.6 }] } } }] }],
        format: ['COMFY_DYNAMICCOMBO_V3'],
      } },
      input_order: { optional: ['seed', 'steps', 'unused'] },
    },
  })
  expect(graph['1']?.inputs).toEqual({ seed: 42, steps: 5, mode: 'fast', 'mode.strength': 0.6 })
  expect(graph['2']?.inputs).toEqual({ seed: 7, steps: 10, mode: 'other' })
})

it('resolves expanded producer outputs regardless of their order or the number of consumers', () => {
  const consumer = { id: 10, type: 'consumer', inputs: [{ name: 'image', link: 1 }] }
  const producer = { id: 20, type: 'producer' }
  for (const order of [[consumer, producer], [producer, consumer]]) {
    const graph = convertUiWorkflowToApi({
      nodes: [...order, { id: 30, type: 'consumer', inputs: [{ name: 'image', link: 4 }] }],
      links: [[1, 20, 0, 10, 0, 'IMAGE'], [4, 20, 0, 30, 0, 'IMAGE']],
      definitions: { subgraphs: [
        { id: 'consumer', inputs: [{ name: 'image', type: 'IMAGE' }],
          nodes: [{ id: 2, type: 'Sink', inputs: [{ name: 'image', link: 2 }] }], links: [[2, -10, 0, 2, 0]] },
        { id: 'producer', outputs: [{ name: 'image', linkIds: [3] }],
          nodes: [{ id: 1, type: 'Source' }], links: [[3, 1, 0, -20, 0]] },
      ] },
    }, info)
    expect(graph['10:2']?.inputs.image).toEqual(['20:1', 0])
    expect(graph['30:2']?.inputs.image).toEqual(['20:1', 0])
    expect(graph['20:1']?.class_type).toBe('Source')
  }
})

it('rejects both recursive definitions and cycles between instances', () => {
  const node = { id: 1, type: 'loop', inputs: [{ name: 'x', link: 1 }] }
  const definitions = { subgraphs: [{ id: 'loop', inputs: [{ name: 'x' }] }] }
  expect(() => convertUiWorkflowToApi({ nodes: [node], links: [[1, 1, 0, 1, 0]], definitions }, info)).toThrow('Cyclic')
  expect(() => convertUiWorkflowToApi({
    nodes: [node], links: [], definitions: { subgraphs: [{ id: 'loop', nodes: [node] }] },
  }, info)).toThrow('Cyclic')
})

it('tracks App Mode controls through nested subgraphs and leaves local widgets private', () => {
  const { graph, hints } = convertUiWorkflowWithHints({
    nodes: [
      { id: 1, type: 'outer', widgets_values: ['hello'], widgets_values_named: { unused: 5 } },
      { id: 2, type: 'Source', widgets_values: [8] },
    ],
    links: [],
    definitions: { subgraphs: [
      { id: 'outer', inputs: [{ name: 'prompt', type: 'STRING', label: 'positive' }, { name: 'unused' }],
        nodes: [{ id: 3, type: 'inner', inputs: [{ name: 'x', link: 1 }], widgets_values: ['', 31] }],
        links: [{ id: 1, origin_id: -10, origin_slot: 0 }] },
      { id: 'inner', inputs: [{ name: 'x', type: 'STRING' }, { name: 'y', type: 'INT' }, { name: 'optional', type: 'IMAGE' }],
        nodes: [{ id: 4, type: 'Sink', inputs: [
          { name: 'text', link: 2 }, { name: 'seed', link: 3 }, { name: 'image', link: 4 }, { name: 'copy', link: 5 },
        ] }],
        links: [[2, -10, 0, 4, 0], [3, -10, 1, 4, 1], [4, -10, 2, 4, 2], [5, -10, 0, 4, 3]] },
    ] },
    extra: { linearData: {
      inputs: [[1, 'positive'], ['1:prompt'], ['inner:4:seed'], [2, 'n'], ['1:unused'], ['missing:x'], [], [2], null],
      outputs: ['inner:4', 2, null, 'missing'],
    } },
  }, { ...info, Source: { input: { required: { n: ['INT'] } } } })
  expect(graph['1:3:4']?.inputs).toEqual({ text: 'hello', seed: 31, copy: 'hello' })
  const prompt = { name: 'prompt', label: 'positive', type: 'STRING', targets: [
    { node: '1:3:4', input: 'text' }, { node: '1:3:4', input: 'copy' },
  ] }
  expect(hints.subgraphInputs).toEqual([prompt])
  expect(hints.linearInputs).toEqual([prompt, prompt,
    { name: 'seed', targets: [{ node: '1:3:4', input: 'seed' }] },
    { name: 'n', label: 'n', targets: [{ node: '2', input: 'n' }] },
  ])
  expect(hints.linearOutputs).toEqual(['1:3:4', '2'])
})

it('inlines a primitive through a reroute and ignores missing, muted, and disconnected sources', () => {
  const sources = [
    { id: 1, type: 'PrimitiveNode', widgets_values: [42] },
    { id: 2, type: 'PrimitiveNode' }, { id: 3, type: 'Reroute' }, { id: 4, type: 'Note' },
    { id: 5, type: 'Reroute', inputs: [{ name: 'loop', link: 5 }] },
    { id: 6, type: 'Source', mode: 2 }, { id: 7, type: 'empty' },
    { id: 8, type: 'Reroute', inputs: [{ name: 'value', link: 1 }] },
  ]
  const inputs = sources.map(({ id }) => ({ name: `input${id}`, link: id }))
  const graph = convertUiWorkflowToApi({
    nodes: [...sources, { id: 9, type: 'Sink', inputs: [...inputs, { name: 'blank' }, { name: 'absent', link: 10 }] }],
    links: [...sources.map(({ id }) => [id, id, 0, 9, id]), null],
    definitions: { subgraphs: [{ id: 'empty' }] },
  }, info)
  expect(graph['9']?.inputs).toEqual({ input1: 42, input8: 42 })
  expect(() => convertUiWorkflowToApi({ nodes: [], links: [] }, {})).toThrow('no executable')
  expect(() => convertUiWorkflowToApi({ nodes: [{ id: 1, type: 'Missing' }], links: [] }, {})).toThrow('no schema')
})
