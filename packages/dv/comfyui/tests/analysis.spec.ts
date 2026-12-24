/** Workflow upload and binding inference against ComfyUI API and worker schemas. */
import { deflateSync } from 'node:zlib'
import { expect, it } from 'vitest'
import {
  analyzeWorkflow, extractPromptFromPng, parseWorkflowUpload, slugifyWorkflowId, validateComfyGraph,
} from '../src/analyze.ts'
import type { ComfyGraphNode } from '../src/types.ts'

function node(class_type: string, inputs: Record<string, unknown> = {}, title = ''): ComfyGraphNode {
  return { class_type, inputs, _meta: { title } }
}

const image = node('SaveImage')
const video = node('SaveVideo')

it('extracts compressed and uncompressed international PNG text and skips malformed chunks', () => {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  const chunk = (name: string, bytes: Buffer) => {
    const size = Buffer.alloc(4)
    size.writeUInt32BE(bytes.length)
    return Buffer.concat([size, Buffer.from(name), bytes, Buffer.alloc(4)])
  }
  const graph = Buffer.from(JSON.stringify({ image }))
  for (const flag of [0, 1]) {
    const data = Buffer.concat([Buffer.from('prompt\0'), Buffer.from([flag, 0]), Buffer.from('en\0prompt\0'),
      flag ? deflateSync(graph) : graph])
    const png = Buffer.concat([signature, chunk('iTXt', data)])
    expect(extractPromptFromPng(new Uint8Array(png))).toEqual(graph.toString())
    expect(parseWorkflowUpload(png)).toEqual({ image })
    expect(extractPromptFromPng(png.subarray(0, -1))).toBeNull()
  }
  const missing = Buffer.concat([signature, chunk('IDAT', Buffer.alloc(0)), chunk('tEXt', Buffer.from('workflow\0{}')),
    ...['other\0info', 'prompt\0\0\0en', 'prompt\0\0\0en\0text'].map(value => chunk('iTXt', Buffer.from(value))),
    chunk('IEND', Buffer.alloc(0))])
  expect(() => parseWorkflowUpload(missing)).toThrow('prompt chunk')
  expect(extractPromptFromPng(Buffer.from('not a png'))).toBeNull()
})

it('rejects invalid uploads before inferring bindings', () => {
  expect(() => parseWorkflowUpload(new Uint8Array([255]))).toThrow('UTF-8')
  expect(() => parseWorkflowUpload(Buffer.from('{'))).toThrow('valid JSON')
  for (const value of [null, {}, { nodes: [], links: [] }, { bad: null }, { bad: { class_type: 'SaveImage' } }]) {
    expect(() => validateComfyGraph(value)).toThrow()
  }
  expect(slugifyWorkflowId('🎞.json')).toBe('comfyui-workflow')
})

it('keeps explicit prompt and dimension bindings separate from heuristic matches', () => {
  const { suggested } = analyzeWorkflow({
    first: node('CLIPTextEncode', { text: 'same' }), selected: node('CLIPTextEncode', { text: 'same' }, 'dv:prompt'),
    sampler: node('KSampler', { positive: ['first', 0] }), seed: node('Value', { value: 1 }, 'dv:seed'),
    w: node('Value', { value: 640 }, 'dv:width'), h: node('Value', { value: 480 }, 'dv:height'),
    len: node('Value', { value: 121 }, 'dv:length'), video,
  })
  expect(suggested.inputs).toEqual({
    prompt: [{ node: 'selected', input: 'text' }], seed: [{ node: 'seed', input: 'value' }],
    frameWidth: [{ node: 'w', input: 'value' }], frameHeight: [{ node: 'h', input: 'value' }],
    numFrames: [{ node: 'len', input: 'value' }],
  })
  expect(suggested.numFramesByDurationSec?.['5']).toBe(121)
})

it('does not infer a negative prompt from the zeroed positive conditioning in Z-Image', () => {
  const { suggested } = analyzeWorkflow({
    sampler: node('KSampler', { positive: ['text', 0], negative: ['zero', 0] }),
    zero: node('ConditioningZeroOut', { conditioning: ['text', 0] }),
    text: node('CLIPTextEncode', { text: 'flower' }), image,
  })
  expect(suggested.inputs.prompt).toEqual([{ node: 'text', input: 'text' }])
  expect(suggested.extra).toBeUndefined()
})

it('traces conditioning leaves once, ignoring cycles, missing links and negative titles', () => {
  const { suggested } = analyzeWorkflow({
    sampler: node('KSampler', { positive: ['switch', 0], negative: ['negative', 0] }),
    switch: node('TextSwitch', { on_true: 'bird', on_false: ['primitive', 0], flag: false, other: ['skip', 0] }),
    primitive: node('PrimitiveString', { value: 'tree', next: ['switch', 0], previous: ['missing', 0] }),
    skip: node('CLIPTextEncode', { text: 'skip' }, 'Negative prompt'),
    negative: node('Prompt', { negative_prompt: 'rain' }), image,
  })
  expect(suggested.inputs.prompt).toEqual([{ node: 'switch', input: 'on_true' }, { node: 'primitive', input: 'value' }])
  expect(suggested.extra?.negative_prompt?.default).toBe('skip')
  const negative = analyzeWorkflow({ sampler: node('Sampler', { negative: ['n', 0] }), n: node('Node', { negative_prompt: 'rain' }), image })
  expect(negative.suggested.extra?.negative_prompt?.default).toBe('rain')
})

it('uses the same V3 COMBO choices for editing, extra parameters and preflight warnings', () => {
  const options = ['euler', 'dpmpp_2m']
  const { availableInputs, warnings, suggested } = analyzeWorkflow({
    sampler: node('Sampler', { sampler_name: 'missing', steps: 3, amount: 0.5, mode: 'any', unknown: 'x', data: {} }, 'dv:extra:sampler'),
    other: node('Other', {}, 'dv:extra:'), image,
  }, { objectInfo: {
    Sampler: { input: { optional: { sampler_name: ['COMBO', { options }], steps: [[3, 5]], amount: [[0.5, false]],
      mode: ['COMBO', { options: [] }], unknown: ['CUSTOM'] } } },
  } })
  expect(availableInputs.map(i => [i.valueType, i.options])).toEqual([
    ['string', options], ['integer', [3, 5]], ['number', [0.5]], ['string', undefined], ['string', undefined],
  ])
  expect(suggested.extra?.sampler?.values).toEqual(options)
  expect(warnings.filter(w => w.includes('not installed'))).toEqual([expect.stringContaining('Sampler.sampler_name')])
})

it('prefers saved media over previews and skips non-media outputs', () => {
  const output = (type: string) => ({ output_node: true, input: { required: { data: [type] } } })
  const { availableOutputs, suggested } = analyzeWorkflow({
    still: node('SaveImage', {}, 'Still image'), preview: node('PreviewImage'), audio: node('SaveAudio'), text: node('ShowText'),
    combine: node('VHS_VideoCombine'), animated: node('SaveAnimatedPNG'), preview2: node('PreviewImage'),
  }, { objectInfo: {
    PreviewImage: { output_node: true, input: { required: { image: ['IMAGE'], mode: [['a', 'b']] } } }, SaveAudio: output('AUDIO'), ShowText: output('STRING'),
    VHS_VideoCombine: output('IMAGE'), SaveAnimatedPNG: output('IMAGE'),
  } })
  expect(availableOutputs.map(o => o.node)).toEqual(['still', 'preview', 'audio', 'combine', 'animated', 'preview2'])
  expect(suggested.output).toEqual({ node: 'combine', field: 'gifs' })
})

it('uses app controls once when subgraph controls repeat the same fields', () => {
  const values = { text: 'hello', negative: 'rain', width: 576, height: 1024, length: 120, seed: 12, enabled: true, offset: -1 }
  const controls = Object.keys(values).map(name => ({ name, label: 'Control', targets: [{ node: 'latent', input: name }] }))
  const { suggested } = analyzeWorkflow({ latent: node('Latent', values), video }, {
    uiHints: { linearInputs: [{ name: 'none', targets: [] }, { name: 'x', targets: [{ node: 'latent', input: 'offset' }] }, ...controls], linearOutputs: [], subgraphInputs: controls },
  })
  expect(suggested.inputs.frameWidth).toEqual([{ node: 'latent', input: 'width' }])
  expect(suggested.frameSizes?.['9:16']).toEqual({ width: 576, height: 1024 })
  expect(suggested.extra?.negative_prompt?.default).toBe('rain')
  expect(suggested.numFramesByDurationSec?.['5']).toBe(120)
})

it('follows the output frame rate and binds only audio sharing the video frame count', () => {
  const { suggested } = analyzeWorkflow({
    unrelated: node('Preview', { fps: 30, frames_number: ['count', 0] }),
    rate: node('PrimitiveInt', { value: 25 }),
    pass: node('ComfyMathExpression', { expression: 'a', 'values.a': ['rate', 0] }),
    count: node('ComfyMathExpression', { expression: 'a * b + 1' }),
    audio: node('AudioLatent', { frames_number: ['count', 1] }),
    latent: node('VideoLatent', { length: ['count', 1] }),
    create: node('CreateVideo', { fps: ['pass', 0] }), video: node('SaveVideo', { video: ['create', 0] }),
  }, { objectInfo: {
    ComfyMathExpression: { output: ['FLOAT', 'INT'] },
    VideoLatent: { input: { required: { length: ['INT', { default: 97, min: 1, step: 8 }] } } },
  } })
  expect(suggested.numFramesByDurationSec?.['6']).toBe(153)
  expect(suggested.inputs.numFrames).toEqual([{ node: 'latent', input: 'length' }, { node: 'audio', input: 'frames_number' }])
})

it('resolves a linked FPS constant and skips cyclic or computed rates', () => {
  const { suggested } = analyzeWorkflow({
    loop: node('PrimitiveInt', { value: ['loop', 0], fps: ['loop', 0] }),
    math: node('ComfyMathExpression', { expression: 'a * 2', frame_rate: ['math', 0] }),
    rate: node('PrimitiveFloat', { value: 16 }), count: node('PrimitiveInt', { value: 81 }),
    latent: node('Latent', { length: ['count', 0] }),
    video: node('SaveVideo', { fps: ['rate', 0] }),
  }, { objectInfo: { Latent: { input: { required: { length: ['INT', { default: 25, min: 1, step: 4 }] } } } } })
  expect(suggested.numFramesByDurationSec?.['2']).toBe(33)
})

it('uses the video node’s frame cadence when a generic integer controls length', () => {
  const { suggested } = analyzeWorkflow({
    control: node('PrimitiveInt', { value: 121 }), latent: node('Latent', { length: ['control', 0] }), video,
  }, {
    uiHints: { linearOutputs: [], subgraphInputs: [], linearInputs: [{ name: 'length', targets: [{ node: 'control', input: 'value' }] }] },
    objectInfo: {
      PrimitiveInt: { output: ['INT'], input: { required: { value: ['INT', { min: -(2 ** 63) }] } } },
      Latent: { input: { required: { length: ['INT', { min: 1, step: 8 }] } } },
    },
  })
  expect(suggested.numFramesByDurationSec).toMatchObject({ 1: 25, 2: 49, 5: 121 })
})

it('keeps a custom mask widget aligned with the following dimensions', () => {
  const bytes = Buffer.from(JSON.stringify({ nodes: [{ id: 1, type: 'Painter', widgets_values: ['', 1216, 960, '#000000'] }], links: [] }))
  const graph = parseWorkflowUpload(bytes, 'mask.json', {
    Painter: { input: { required: {
      mask: ['STRING', { widgetType: 'PAINTER', image_upload: true }], width: ['INT'], height: ['INT'], bg_color: ['COLOR'],
    } } },
  })
  expect(graph['1']?.inputs).toEqual({ mask: '', width: 1216, height: 960, bg_color: '#000000' })
})

it('uses only pure integer helpers for editable sizes', () => {
  const dimensions = { width: ['size', 0], height: ['size', 1], frames: ['size', 2] }
  const size = node('ResolutionSelector', { multiple: 32 })
  const { suggested } = analyzeWorkflow({ size, latent: node('EmptyLatentImage', dimensions), image })
  expect(suggested.sizeStep).toBe(32)
  const { suggested: dynamic } = analyzeWorkflow({
    source: node('ImageSize', { image: ['input', 0] }), other: node('Unknown'),
    latent: node('Latent', { width: ['source', 0], height: ['other', 0], length: ['missing', 0] }), video,
  })
  expect(dynamic.inputs).toEqual({})
  for (const type of ['IMAGE', 'VIDEO', 'MASK', 'LATENT', 'AUDIO']) {
    const { suggested: derived } = analyzeWorkflow({
      source: node('SizeFromMedia', { item: ['start', 0] }), other: node('NoOutput'),
      latent: node('Latent', { width: ['source', 0], height: ['other', 0] }), video,
    }, { objectInfo: { SizeFromMedia: { output: ['INT'], input: { required: { item: [type] } } }, NoOutput: {} } })
    expect(derived.inputs).toEqual({})
  }
})

it('preserves custom aspect ratios and worker defaults for linked controls', () => {
  const { suggested } = analyzeWorkflow({
    size: node('Size', { value: ['constant', 0] }),
    latent: node('Latent', { width: ['size', 0], height: 512 }), video,
  }, { objectInfo: {
    Size: { output: ['INT'], input: { required: { value: ['INT'], mode: [['s']] } } },
    Latent: { input: { optional: { width: ['INT', { default: 1024 }] } } },
  } })
  expect(suggested.frameSizes?.['2:1']).toEqual({ width: 1024, height: 512 })
  expect(analyzeWorkflow({ latent: node('Latent', { width: 480, height: 640 }), video }).suggested.frameSizes?.['3:4']).toBeDefined()
})

it('infers frame roles from tags and downstream inputs and supports video and audio uploads', () => {
  const load = (title = '') => node('LoadImage', { image: 'frame.png' }, title)
  const task = (...loaders: ComfyGraphNode[]) => analyzeWorkflow({ ...Object.fromEntries(loaders.entries()), video }).suggested.task
  expect(task(load())).toBe('i2v')
  expect(task(load(), load())).toBe('fl2v')
  expect(task(load('dv:last_frame'))).toBe('l2v')
  expect(task(load('dv:first_frame'), load('dv:reference'))).toBe('ref2v')
  expect(task(load('First image'), load('Last image'))).toBe('fl2v')
  expect(task(node('LoadVideo', { file: 'sample.mp4' }))).toBe('v2v')
  expect(task(load(), node('Custom', { end_image: ['0', 0], more: ['0', 0] }))).toBe('l2v')
  expect(analyzeWorkflow({ loader: load(), image }).warnings[0]).toContain('baked-in defaults')
  const { suggested } = analyzeWorkflow({
    clip: node('Clip', { file: 'x' }), sound: node('Sound', { file: 'y' }), video,
  }, { objectInfo: {
    Clip: { input: { required: { file: ['COMBO', { video_upload: true }] } } },
    Sound: { input: { required: { file: ['COMBO', { audio_upload: true }] } } },
  } })
  expect(suggested.inputs.references?.map(r => r.mediaType)).toEqual(['video', 'audio'])
})

it('preserves an empty prompt and keeps negative text and bounded extras distinct', () => {
  const { suggested } = analyzeWorkflow({
    caption: node('Custom', { prompt: '' }), n1: node('Text', { text: 'dark' }, 'Negative'),
    n2: node('Text', { text: 'noise' }, 'Negative'), num: node('Step', { value: 4 }, 'dv:extra:steps'),
    guide: node('Guide', { cond: ['n1', 0] }), image,
  }, { objectInfo: {
    Step: { input: { required: { value: ['INT', { min: 2, max: 16 }] } } },
    Guide: { input: { required: { cond: ['CONDITIONING'] } } },
  } })
  expect(suggested.inputs.prompt).toEqual([{ node: 'caption', input: 'prompt' }])
  expect(suggested.extra).toMatchObject({ negative_prompt: { default: 'dark' }, steps: { min: 2, max: 16 } })
})

it('reserves the original frame count and omits duplicate or out-of-range suggestions', () => {
  const { suggested } = analyzeWorkflow({
    latent: node('Latent', { width: 1024, height: 576, length: 49 }), video: node('SaveVideo', { fps: 16 }),
  }, { objectInfo: { Latent: { input: { required: { length: ['INT', { min: 25, max: 73, step: 24 }] } } } } })
  expect(suggested.numFramesByDurationSec).toEqual({ 1: 25, 3: 49, 4: 73 })
})

it('allows text-only Wan VACE when all consumers of the omitted video components are optional', () => {
  const graph = {
    image: node('LoadImage', { image: 'image.png' }), clip: node('LoadVideo', { file: 'clip.mp4' }),
    split: node('GetVideoComponents', { video: ['clip', 0] }),
    wan: node('WanVaceToVideo', { control_video: ['split', 0], reference_image: ['image', 0] }), video,
  }
  const objectInfo = {
    GetVideoComponents: { input: { required: { video: ['VIDEO'] } } },
    WanVaceToVideo: { input: { optional: { control_video: ['IMAGE'], reference_image: ['IMAGE'] } } },
  }
  expect(analyzeWorkflow(graph, { objectInfo }).suggested).toMatchObject({ task: 'ref2v', minReferences: 0 })
  const required = { ...graph, save: node('SaveAudio', { audio: ['split', 1] }) }
  expect(analyzeWorkflow(required, { objectInfo }).suggested.minReferences).toBe(1)
})
