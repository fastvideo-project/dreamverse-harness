import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeWorkflow, extractPromptFromPng, parseWorkflowUpload, parseWorkflowUploadWithHints } from '../src/analyze.ts'
import { validateWorkflowBinding, WorkflowStore } from '../src/store.ts'
import { convertUiWorkflowToApi } from '../src/ui-convert.ts'
import { bindGraph, validateExtra } from '../src/workflow.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dv-comfyui-store-'))
  dirs.push(dir)
  return dir
}

/** Build a minimal PNG buffer containing one `tEXt` chunk with key/value. */
function makePngWithText(key: string, value: string): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
  }
  const textData = Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(value, 'utf8')])
  return Buffer.concat([sig, chunk('tEXt', textData), chunk('IEND', Buffer.alloc(0))])
}

const IMAGE_GRAPH = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl.safetensors' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] }, _meta: { title: 'Positive Prompt' } },
  '3': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['1', 1] }, _meta: { title: 'Negative Prompt' } },
  '4': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
  '5': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7.5, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
  '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
  '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'dv/img', images: ['6', 0] } },
}

const AUDIO_GRAPH = {
  '1': { class_type: 'EmptyAudio', inputs: { duration: 2.0, sample_rate: 44100, channels: 2 }, _meta: { title: 'dv:extra:duration' } },
  '2': { class_type: 'SaveAudio', inputs: { filename_prefix: 'dv/audio', audio: ['1', 0] } },
}

const I2V_GRAPH = {
  '1': { class_type: 'LoadImage', inputs: { image: 'start.png' } },
  '2': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: 'ocean waves', width: 1344, height: 768, length: 124, first_frame: ['1', 0] } },
  '3': { class_type: 'RandomNoise', inputs: { noise_seed: 7 } },
  '4': { class_type: 'SaveVideo', inputs: { filename_prefix: 'dv/i2v', format: 'mp4', video: ['2', 0] } },
}

describe('ComfyUI workflow parser & analyzer', () => {
  it('extracts embedded API prompt JSON from a ComfyUI PNG', () => {
    const png = makePngWithText('prompt', JSON.stringify(IMAGE_GRAPH))
    expect(extractPromptFromPng(png)).toBe(JSON.stringify(IMAGE_GRAPH))
    const parsed = parseWorkflowUpload(png, 'my-sdxl.png')
    expect(parsed['7']?.class_type).toBe('SaveImage')
  })

  it('rejects ComfyUI UI-format JSON when no object_info is supplied, and converts it when object_info is available', () => {
    const uiJson = JSON.stringify({ last_node_id: 2, nodes: [{ id: 1, type: 'SaveImage' }], links: [] })
    expect(() => parseWorkflowUpload(Buffer.from(uiJson, 'utf8'), 'ui.json')).toThrow('Export (API)')

    const objectInfo = {
      LoadImage: {
        input: { required: { image: [['cat.png'], { image_upload: true }] } },
        input_order: { required: ['image'] },
      },
      KSampler: {
        input: {
          required: {
            seed: ['INT', { default: 0, control_after_generate: true }],
            steps: ['INT', { default: 20 }],
            image: ['IMAGE', {}],
          },
        },
        input_order: { required: ['seed', 'steps', 'image'] },
      },
      BlockSparseAttention: {
        input: {
          required: {
            model: ['IMAGE', {}],
            selection: ['COMFY_DYNAMICCOMBO_V3', {
              options: [
                { key: 'vsa', inputs: { required: { keep_percent: ['FLOAT', { default: 10 }] } } },
              ],
            }],
          },
        },
        input_order: { required: ['model', 'selection'] },
      },
      SaveImage: {
        input: { required: { images: ['IMAGE', {}], filename_prefix: ['STRING', { default: 'ComfyUI' }] } },
        input_order: { required: ['images', 'filename_prefix'] },
      },
    }

    const uiWorkflow = {
      nodes: [
        { id: 1, type: 'LoadImage', mode: 0, inputs: [], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [10] }], widgets_values: ['cat.png', 'image'] },
        { id: 2, type: 'Reroute', mode: 0, inputs: [{ name: '', type: '*', link: 10 }], outputs: [{ name: '', type: 'IMAGE', links: [11] }] },
        { id: 3, type: 'BlockSparseAttention', mode: 4, inputs: [{ name: 'model', type: 'IMAGE', link: 11 }], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [12] }], widgets_values: ['vsa', 10] },
        { id: 4, type: 'KSampler', title: 'Main Sampler', mode: 0, inputs: [{ name: 'image', type: 'IMAGE', link: 12 }], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [13] }], widgets_values: [42, 'randomize', 12] },
        { id: 5, type: 'SaveImage', mode: 0, inputs: [{ name: 'images', type: 'IMAGE', link: 13 }], outputs: [], widgets_values: ['dv/out'] },
        { id: 6, type: 'MarkdownNote', mode: 0, inputs: [], outputs: [], widgets_values: ['ignore me'] },
        { id: 7, type: 'SaveImage', mode: 2, inputs: [{ name: 'images', type: 'IMAGE', link: 13 }], outputs: [], widgets_values: ['muted'] },
      ],
      links: [
        [10, 1, 0, 2, 0, 'IMAGE'],
        [11, 2, 0, 3, 0, 'IMAGE'],
        [12, 3, 0, 4, 0, 'IMAGE'],
        [13, 4, 0, 5, 0, 'IMAGE'],
      ],
    }

    const api = parseWorkflowUpload(Buffer.from(JSON.stringify(uiWorkflow), 'utf8'), 'ui.json', objectInfo)
    expect(Object.keys(api).sort()).toEqual(['1', '4', '5'])
    expect(api['1']?.inputs).toEqual({ image: 'cat.png' })
    expect(api['4']).toEqual({
      class_type: 'KSampler',
      inputs: { seed: 42, steps: 12, image: ['1', 0] },
      _meta: { title: 'Main Sampler' },
    })
    expect(api['5']?.inputs).toEqual({ images: ['4', 0], filename_prefix: 'dv/out' })
  })

  it('converts ComfyUI UI workflows with V3 dynamic combos and definitions.subgraphs', () => {
    const objectInfo = {
      EmptyImage: {
        input: { required: { width: ['INT', { default: 512 }], height: ['INT', { default: 512 }], batch_size: ['INT', { default: 1 }], color: ['INT', { default: 0 }] } },
        input_order: { required: ['width', 'height', 'batch_size', 'color'] },
      },
      SaveVideo: {
        input: {
          required: {
            video: ['IMAGE', {}],
            filename_prefix: ['STRING', { default: 'video/out' }],
            format: ['COMFY_DYNAMICCOMBO_V3', {
              options: [
                { key: 'mp4', inputs: { required: { codec: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'h264', inputs: { required: {} } }] }] } } },
              ],
            }],
          },
        },
        input_order: { required: ['video', 'filename_prefix', 'format'] },
      },
    }
    const uiWorkflow = {
      nodes: [
        { id: 10, type: 'sg-uuid', mode: 0, inputs: [], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }], widgets_values: [768, 512], widgets_values_named: { width: 768, height: 512 } },
        { id: 20, type: 'SaveVideo', mode: 0, inputs: [{ name: 'video', type: 'IMAGE', link: 1 }], outputs: [], widgets_values: ['video/sg', 'mp4', 'h264'] },
      ],
      links: [[1, 10, 0, 20, 0, 'IMAGE']],
      definitions: {
        subgraphs: [{
          id: 'sg-uuid',
          inputNode: { id: -10 },
          outputNode: { id: -20 },
          inputs: [
            { name: 'width', type: 'INT', linkIds: [100] },
            { name: 'height', type: 'INT', linkIds: [101] },
          ],
          outputs: [{ name: 'IMAGE', type: 'IMAGE', linkIds: [102] }],
          nodes: [
            {
              id: 1, type: 'EmptyImage', mode: 0,
              inputs: [{ name: 'width', type: 'INT', link: 100 }, { name: 'height', type: 'INT', link: 101 }],
              outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [102] }],
              widgets_values: [64, 64, 1, 255],
            },
          ],
          links: [
            { id: 100, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'INT' },
            { id: 101, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1, type: 'INT' },
            { id: 102, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0, type: 'IMAGE' },
          ],
        }],
      },
    }
    const api = convertUiWorkflowToApi(uiWorkflow, objectInfo)
    expect(api['10:1']?.inputs).toEqual({ width: 768, height: 512, batch_size: 1, color: 255 })
    expect(api['20']?.inputs).toEqual({
      video: ['10:1', 0],
      filename_prefix: 'video/sg',
      format: 'mp4',
      'format.codec': 'h264',
    })
  })

  it('auto-infers t2i bindings, negative_prompt extra, and missing worker nodes', () => {
    const analyzed = analyzeWorkflow(IMAGE_GRAPH, {
      filename: 'Flux Studio.api.json',
      objectInfo: {
        CLIPTextEncode: { input: { required: { text: ['STRING', {}] } } },
        EmptyLatentImage: { input: { required: { width: ['INT', { min: 64, max: 4096 }], height: ['INT', { min: 64, max: 4096 }] } } },
        KSampler: { input: { required: { seed: ['INT', {}], steps: ['INT', { min: 1, max: 100 }], cfg: ['FLOAT', { min: 1, max: 30 }] } } },
        VAEDecode: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
      },
    })
    expect(analyzed.missingNodes).toEqual(['CheckpointLoaderSimple'])
    expect(analyzed.suggested).toMatchObject({
      id: 'flux-studio',
      displayName: 'Flux Studio (ComfyUI)',
      modality: 'image',
      task: 't2i',
      defaultImageSize: { width: 1024, height: 1024 },
      output: { node: '7', field: 'images' },
      inputs: {
        prompt: [{ node: '2', input: 'text' }],
        seed: [{ node: '5', input: 'seed' }],
        frameWidth: [{ node: '4', input: 'width' }],
        frameHeight: [{ node: '4', input: 'height' }],
      },
    })
    expect(analyzed.suggested.extra?.['negative_prompt']?.targets).toEqual([{ node: '3', input: 'text' }])
  })

  it('auto-infers i2v video workflows and dv:extra tags on audio workflows', () => {
    const i2v = analyzeWorkflow(I2V_GRAPH, { filename: 'FastH3 I2V.json' })
    expect(i2v.suggested).toMatchObject({
      id: 'fasth3-i2v',
      modality: 'video',
      task: 'i2v',
      inputs: {
        prompt: [{ node: '2', input: 'prompt' }],
        seed: [{ node: '3', input: 'noise_seed' }],
        firstFrame: [{ node: '1', input: 'image' }],
      },
      output: { node: '4', field: 'images' },
    })

    const audio = analyzeWorkflow(AUDIO_GRAPH, { filename: 'Tone Gen.json' })
    expect(audio.suggested).toMatchObject({
      id: 'tone-gen',
      modality: 'audio',
      task: 't2a',
      output: { node: '2', field: 'audio' },
    })
    expect(audio.suggested.extra?.['duration']?.targets).toEqual([{ node: '1', input: 'duration' }])

    // Two LoadImage nodes wired into ref_images.* on MiniMaxH3ReferenceToVideo -> ref2v (not fl2v).
    const r2vGraph = {
      '137': { class_type: 'LoadImage', inputs: { image: 'hero.png' } },
      '139': { class_type: 'LoadImage', inputs: { image: 'dragon.png' } },
      '138': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'Hero faces the dragon' } },
      '136': {
        class_type: 'MiniMaxH3ReferenceToVideo',
        inputs: {
          prompt: ['138', 0],
          'ref_images.ref_image_0': ['137', 0],
          'ref_images.ref_image_1': ['139', 0],
          width: 1344,
          height: 768,
          length: 124,
        },
      },
      '129': { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
      '92': { class_type: 'SaveVideo', inputs: { video: ['136', 0] } },
    }
    const r2v = analyzeWorkflow(r2vGraph, { filename: 'video_minimax_h3_r2v.json' })
    expect(r2v.suggested).toMatchObject({
      modality: 'video',
      task: 'ref2v',
      inputs: {
        prompt: [{ node: '138', input: 'value' }],
        seed: [{ node: '129', input: 'noise_seed' }],
        references: [
          { mediaType: 'image', targets: [{ node: '137', input: 'image' }] },
          { mediaType: 'image', targets: [{ node: '139', input: 'image' }] },
        ],
      },
    })

    // SaveImageAdvanced output + subgraph prompt fan-out to both TextGenerateV2 and ComfySwitchNode.on_false.
    const qwen21Graph = {
      '13': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '1:1 (Square)', megapixels: 1, multiple: 8 } },
      '459:471': { class_type: 'TextGenerateV2', inputs: { prompt: 'default poster prompt', thinking: false } },
      '459:474': { class_type: 'ComfySwitchNode', inputs: { switch: false, on_true: ['459:471', 0], on_false: 'default poster prompt' } },
      '459:488': { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
      '461': { class_type: 'SaveImageAdvanced', inputs: { images: ['459:457', 0], filename_prefix: 'Qwen_image_2.1' } },
    }
    const qwen21 = analyzeWorkflow(qwen21Graph, { filename: 'image_qwen_image_2_1_turbo_t2i.json' })
    expect(qwen21.warnings).toEqual([])
    expect(qwen21.suggested).toMatchObject({
      modality: 'image',
      task: 't2i',
      output: { node: '461', field: 'images' },
      inputs: {
        prompt: [{ node: '459:471', input: 'prompt' }, { node: '459:474', input: 'on_false' }],
        seed: [{ node: '459:488', input: 'noise_seed' }],
      },
    })
  })

  it('binds multi-target inputs and validates extra parameter types/ranges/enums', () => {
    const analyzed = analyzeWorkflow(IMAGE_GRAPH, { filename: 'Test.json' })
    const binding = {
      ...analyzed.suggested,
      extra: {
        negative_prompt: { type: 'string' as const, targets: [{ node: '3', input: 'text' }] },
        steps: { type: 'integer' as const, min: 1, max: 50, targets: [{ node: '5', input: 'steps' }] },
      },
    }
    expect(validateExtra(binding, { negative_prompt: 'watermark', steps: 12 })).toEqual([])
    expect(validateExtra(binding, { steps: 99, bogus: 1 })).toEqual([
      'Workflow Test (ComfyUI) takes no extra parameter bogus.',
      'extra.steps must be at most 50.',
    ])
    const patched = bindGraph(IMAGE_GRAPH, binding, {
      prompt: 'a golden retriever', seed: 999, frameWidth: 768, frameHeight: 512,
      extra: { negative_prompt: 'lowres', steps: 12 },
    })
    expect(patched['2']?.inputs['text']).toBe('a golden retriever')
    expect(patched['3']?.inputs['text']).toBe('lowres')
    expect(patched['4']?.inputs).toMatchObject({ width: 768, height: 512 })
    expect(patched['5']?.inputs).toMatchObject({ seed: 999, steps: 12 })
  })

  it('supports Tier 1 (App Mode linearData), Tier 2 (subgraph fan-out), and Tier 3 (object_info flags + CONDITIONING trace)', () => {
    // Tier 1: App Mode `extra.linearData` explicitly picks output node and prompt/seed inputs.
    const tier1ObjectInfo = {
      CLIPTextEncode: { input: { required: { text: ['STRING', {}] } } },
      KSampler: { input: { required: { positive: ['CONDITIONING', {}], seed: ['INT', {}] } } },
      SaveImage: { output_node: true, input: { required: { images: ['IMAGE', {}], filename_prefix: ['STRING', {}] } } },
    }
    const tier1Ui = {
      nodes: [
        { id: 1, type: 'CLIPTextEncode', inputs: [], widgets_values: ['unused helper'] },
        { id: 2, type: 'CLIPTextEncode', inputs: [], widgets_values: ['hero prompt'] },
        { id: 3, type: 'KSampler', inputs: [{ name: 'positive', link: 1 }], widgets_values: [77] },
        { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 2 }], widgets_values: ['first'] },
        { id: 5, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }], widgets_values: ['final'] },
      ],
      links: [
        [1, 2, 0, 3, 0, 'CONDITIONING'],
        [2, 3, 0, 4, 0, 'IMAGE'],
        [3, 3, 0, 5, 0, 'IMAGE'],
      ],
      extra: {
        linearMode: true,
        linearData: {
          inputs: [['2:text', 'positive_prompt'], ['3:seed', 'seed']],
          outputs: ['5'],
        },
      },
    }
    const parsed1 = parseWorkflowUploadWithHints(Buffer.from(JSON.stringify(tier1Ui)), 'app-mode.json', tier1ObjectInfo)
    const analyzed1 = analyzeWorkflow(parsed1.graph, { filename: 'app-mode.json', objectInfo: tier1ObjectInfo, uiHints: parsed1.uiHints })
    expect(analyzed1.warnings).toEqual([])
    expect(analyzed1.suggested).toMatchObject({
      modality: 'image',
      task: 't2i',
      output: { node: '5', field: 'images' },
      inputs: {
        prompt: [{ node: '2', input: 'text' }],
        seed: [{ node: '3', input: 'seed' }],
      },
    })

    // Tier 2: Subgraph `positive_prompt` fans out to TWO internal nodes even when default prompt is empty ("").
    const tier2ObjectInfo = {
      TextGenerateV2: { input: { required: { prompt: ['STRING', {}] } } },
      ComfySwitchNode: { input: { required: { switch: ['BOOLEAN', {}], on_true: ['STRING', {}], on_false: ['STRING', {}] } } },
      SaveImageAdvanced: { output_node: true, input: { required: { images: ['IMAGE', {}], filename_prefix: ['STRING', {}] } } },
    }
    const tier2Ui = {
      nodes: [
        {
          id: 459, type: 'sg-qwen',
          inputs: [{ name: 'prompt', label: 'positive_prompt', type: 'STRING', link: null }],
          widgets_values_named: { prompt: '' },
        },
        { id: 461, type: 'SaveImageAdvanced', inputs: [{ name: 'images', link: 1 }], widgets_values: ['out'] },
      ],
      links: [[1, 459, 0, 461, 0, 'IMAGE']],
      definitions: {
        subgraphs: [{
          id: 'sg-qwen',
          inputNode: { id: -10 },
          outputNode: { id: -20 },
          inputs: [{ name: 'prompt', label: 'positive_prompt', type: 'STRING', linkIds: [10, 11] }],
          outputs: [{ name: 'IMAGE', type: 'IMAGE', linkIds: [12] }],
          nodes: [
            { id: 471, type: 'TextGenerateV2', inputs: [{ name: 'prompt', link: 10 }], widgets_values: [] },
            { id: 474, type: 'ComfySwitchNode', inputs: [{ name: 'on_true', link: 13 }, { name: 'on_false', link: 11 }], widgets_values: [false] },
          ],
          links: [
            [10, -10, 0, 471, 0, 'STRING'],
            [11, -10, 0, 474, 1, 'STRING'],
            [13, 471, 0, 474, 0, 'STRING'],
            [12, 474, 0, -20, 0, 'IMAGE'],
          ],
        }],
      },
    }
    const parsed2 = parseWorkflowUploadWithHints(Buffer.from(JSON.stringify(tier2Ui)), 'qwen-empty-default.json', tier2ObjectInfo)
    const analyzed2 = analyzeWorkflow(parsed2.graph, { filename: 'qwen-empty-default.json', objectInfo: tier2ObjectInfo, uiHints: parsed2.uiHints })
    expect(analyzed2.warnings).toEqual([])
    expect(analyzed2.suggested.output).toEqual({ node: '461', field: 'images' })
    expect(analyzed2.suggested.inputs.prompt).toEqual([
      { node: '459:471', input: 'prompt' },
      { node: '459:474', input: 'on_false' },
    ])

    // Tier 3: Custom output_node, custom *_upload loader, and backward CONDITIONING trace with identical titles.
    const tier3ObjectInfo = {
      MyCustomRefPicker: { input: { required: { ref_pic: [['a.png'], { image_upload: true }] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING', {}] } } },
      KSampler: { input: { required: { positive: ['CONDITIONING', {}], negative: ['CONDITIONING', {}], seed: ['INT', {}] } } },
      CustomRefVideo: { input: { required: { ref_image: ['IMAGE', {}], samples: ['LATENT', {}] } } },
      PreviewImage: { output_node: true, input: { required: { images: ['IMAGE', {}] } } },
      MyCustomVideoExporter: { output_node: true, input: { required: { video: ['VIDEO', {}], filename_prefix: ['STRING', {}] } } },
    }
    const tier3Api = {
      '10': { class_type: 'MyCustomRefPicker', inputs: { ref_pic: 'a.png' } },
      '20': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, lowres' }, _meta: { title: 'CLIP Text Encode (Prompt)' } },
      '21': { class_type: 'CLIPTextEncode', inputs: { text: 'cinematic sunset' }, _meta: { title: 'CLIP Text Encode (Prompt)' } },
      '30': { class_type: 'KSampler', inputs: { positive: ['21', 0], negative: ['20', 0], seed: 123 } },
      '40': { class_type: 'CustomRefVideo', inputs: { ref_image: ['10', 0], samples: ['30', 0] } },
      '50': { class_type: 'PreviewImage', inputs: { images: ['40', 0] } },
      '60': { class_type: 'MyCustomVideoExporter', inputs: { video: ['40', 0], filename_prefix: 'out' } },
    }
    const analyzed3 = analyzeWorkflow(tier3Api, { filename: 'custom-tier3.json', objectInfo: tier3ObjectInfo })
    expect(analyzed3.warnings).toEqual([])
    expect(analyzed3.suggested).toMatchObject({
      modality: 'video',
      task: 'ref2v',
      output: { node: '60', field: 'images' },
      inputs: {
        prompt: [{ node: '21', input: 'text' }],
        seed: [{ node: '30', input: 'seed' }],
        references: [{ mediaType: 'image', targets: [{ node: '10', input: 'ref_pic' }] }],
      },
    })
    expect(analyzed3.suggested.extra?.['negative_prompt']?.targets).toEqual([{ node: '20', input: 'text' }])
  })

  it('enforces pre-flight validation, linked ResolutionSelector sizing, and optional ref2v unlinking', () => {
    // 1. Missing output node throws instead of silently falling back to node 0.
    expect(() => analyzeWorkflow({
      '13': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '1:1 (Square)', megapixels: 1, multiple: 8 } },
    }, {
      filename: 'no-output.json',
      objectInfo: {
        ResolutionSelector: { output_node: false, output: ['INT', 'INT'], input: { required: {} } },
      },
    })).toThrow('Workflow has no media output node')

    // 2. /node_replacements suppresses false missingNodes; COMBO check warns on missing weights but skips image_upload.
    const objectInfo = {
      UNETLoader: { input: { required: { unet_name: ['COMBO', { options: ['installed.safetensors'] }] } } },
      LoadImage: { input: { required: { image: [['other.png'], { image_upload: true }] } } },
      ResolutionSelector: { output: ['INT', 'INT'], input: { required: { aspect_ratio: ['COMBO', { options: ['1:1 (Square)', '16:9 (Widescreen)'] }], megapixels: ['FLOAT', {}], multiple: ['INT', {}] } } },
      EmptyLatentImage: { output: ['LATENT'], input: { required: { width: ['INT', { step: 8 }], height: ['INT', { step: 8 }] } } },
      MiniMaxH3ReferenceToVideo: {
        output: ['LATENT'],
        input: {
          required: { prompt: ['STRING', {}], width: ['INT', { step: 16 }], height: ['INT', { step: 16 }] },
          optional: { ref_images: ['AUTOGROW', {}] },
        },
      },
      SaveVideo: { output_node: true, input: { required: { video: ['VIDEO', {}], filename_prefix: ['STRING', {}] } } },
    }
    const r2vGraph = {
      '1': { class_type: 'DeprecatedNodeOld', inputs: {} },
      '2': { class_type: 'UNETLoader', inputs: { unet_name: 'missing_model.safetensors' } },
      '13': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '1:1 (Square)', megapixels: 1, multiple: 16 } },
      '137': { class_type: 'LoadImage', inputs: { image: 'mecha_dragon_lightning.png' } },
      '139': { class_type: 'LoadImage', inputs: { image: 'placeholder_2.png' } },
      '136': {
        class_type: 'MiniMaxH3ReferenceToVideo',
        inputs: {
          prompt: 'Hero walks through neon rain',
          width: ['13', 0],
          height: ['13', 1],
          'ref_images.ref_image_0': ['137', 0],
          'ref_images.ref_image_1': ['139', 0],
        },
      },
      '92': { class_type: 'SaveVideo', inputs: { video: ['136', 0], filename_prefix: 'video/out' } },
    }
    const analyzed = analyzeWorkflow(r2vGraph, {
      filename: 'r2v-preflight.json',
      objectInfo,
      nodeReplacements: { DeprecatedNodeOld: [{ new_node_id: 'UNETLoader' }] },
    })
    expect(analyzed.missingNodes).toEqual([])
    expect(analyzed.warnings).toHaveLength(1)
    expect(analyzed.warnings[0]).toContain('missing_model.safetensors')
    expect(analyzed.warnings[0]).not.toContain('mecha_dragon_lightning.png')
    expect(analyzed.suggested).toMatchObject({
      modality: 'video',
      task: 'ref2v',
      minReferences: 0,
      inputs: {
        frameWidth: [{ node: '136', input: 'width' }],
        frameHeight: [{ node: '136', input: 'height' }],
      },
    })

    // 3. Unlinking unused reference loaders in bindGraph() when only 1 of 2 refs (or 0) is supplied.
    const boundOne = bindGraph(r2vGraph, analyzed.suggested, {
      prompt: 'Custom prompt',
      frameWidth: 1344,
      frameHeight: 768,
      referencePaths: ['dreamverse/hero.png'],
    })
    expect(boundOne['136']?.inputs).toMatchObject({ width: 1344, height: 768, 'ref_images.ref_image_0': ['137', 0] })
    expect(boundOne['136']?.inputs['ref_images.ref_image_1']).toBeUndefined()
    expect(boundOne['137']?.inputs['image']).toBe('dreamverse/hero.png')
    expect(boundOne['139']).toBeUndefined()

    const boundZero = bindGraph(r2vGraph, analyzed.suggested, {
      prompt: 'Text-only prompt',
      referencePaths: [],
    })
    expect(boundZero['136']?.inputs['ref_images.ref_image_0']).toBeUndefined()
    expect(boundZero['136']?.inputs['ref_images.ref_image_1']).toBeUndefined()
    expect(boundZero['137']).toBeUndefined()
    expect(boundZero['139']).toBeUndefined()
    // When frameWidth/frameHeight are omitted, ResolutionSelector links stay intact.
    expect(boundZero['136']?.inputs['width']).toEqual(['13', 0])
    expect(boundZero['136']?.inputs['height']).toEqual(['13', 1])
  })

  it('synthesizes standard video aspect ratios and 1s..10s frame counts from /object_info cadence', () => {
    const wanObjectInfo = {
      LoadImage: { input: { required: { image: [['start.png'], { image_upload: true }] } } },
      WanImageToVideo: {
        output: ['CONDITIONING', 'CONDITIONING', 'LATENT'],
        input: {
          required: {
            width: ['INT', { default: 832, min: 16, max: 16384, step: 16 }],
            height: ['INT', { default: 480, min: 16, max: 16384, step: 16 }],
            length: ['INT', { default: 81, min: 1, max: 16384, step: 4 }],
          },
        },
      },
      CreateVideo: { input: { required: { fps: ['FLOAT', { default: 16 }] } } },
      SaveVideo: { output_node: true, input: { required: { video: ['VIDEO', {}] } } },
    }
    const wanGraph = {
      '1': { class_type: 'LoadImage', inputs: { image: 'start.png' } },
      '2': { class_type: 'WanImageToVideo', inputs: { prompt: 'ocean', width: 512, height: 512, length: 33, start_image: ['1', 0] } },
      '3': { class_type: 'CreateVideo', inputs: { fps: 16 } },
      '4': { class_type: 'SaveVideo', inputs: { video: ['3', 0] } },
    }
    const analyzed = analyzeWorkflow(wanGraph, { filename: 'wan-i2v.json', objectInfo: wanObjectInfo })
    expect(Object.keys(analyzed.suggested.frameSizes ?? {}).sort()).toEqual(['16:9', '1:1', '3:4', '4:3', '9:16'])
    expect(analyzed.suggested.frameSizes?.['1:1']).toEqual({ width: 512, height: 512 })
    // All synthesized sizes are snapped to step=16.
    for (const size of Object.values(analyzed.suggested.frameSizes ?? {})) {
      expect(size.width % 16).toBe(0)
      expect(size.height % 16).toBe(0)
    }
    // 1s..10s frame counts follow Wan's 1 + 4k cadence at 16fps.
    expect(analyzed.suggested.numFramesByDurationSec).toEqual({
      '1': 17, '2': 33, '3': 49, '4': 65, '5': 81,
      '6': 97, '7': 113, '8': 129, '9': 145, '10': 161,
    })
  })
})

describe('WorkflowStore persistence', () => {
  it('persists, reloads, overwrites, and deletes user workflows alongside built-in FastH3 V2', async () => {
    const dir = tempDir()
    const store = new WorkflowStore(dir)
    const initial = await store.list()
    expect(initial.map(w => w.id)).toEqual(['fasth3-v2'])

    const analyzed = analyzeWorkflow(IMAGE_GRAPH, { filename: 'sdxl-custom.json' })
    await store.save(analyzed.graph, analyzed.suggested)

    // Duplicate save fails without overwrite; built-in collision fails too.
    await expect(store.save(analyzed.graph, analyzed.suggested)).rejects.toThrow('already exists')
    await expect(store.save(analyzed.graph, { ...analyzed.suggested, id: 'fasth3-v2' })).rejects.toThrow('built-in workflow name')

    // Reload from fresh store instance.
    const reloaded = await new WorkflowStore(dir).list()
    expect(reloaded.map(w => w.id)).toEqual(['fasth3-v2', 'sdxl-custom'])

    // Overwrite updates displayName.
    await store.save(analyzed.graph, { ...analyzed.suggested, displayName: 'SDXL Updated' }, { overwrite: true })
    expect((await store.list()).find(w => w.id === 'sdxl-custom')?.binding.displayName).toBe('SDXL Updated')

    // Delete user workflow works; built-in cannot be deleted.
    await expect(store.delete('fasth3-v2')).rejects.toThrow('cannot be deleted')
    await store.delete('sdxl-custom')
    expect((await store.list()).map(w => w.id)).toEqual(['fasth3-v2'])
  })
})

it('validates user bindings before registration and drops empty optional fields', () => {
  const binding = analyzeWorkflow(IMAGE_GRAPH, { id: 'sample' }).suggested
  const targets = [{ node: '2', input: 'text' }]
  const skill = { name: 'test-skill', description: 'Help', content: 'Try this' }
  const validate = (patch: object) => validateWorkflowBinding({ ...binding, ...patch }, IMAGE_GRAPH)
  expect(() => validateWorkflowBinding(null, IMAGE_GRAPH)).toThrow('JSON object')
  for (const patch of [
    { id: '../bad' }, { displayName: null }, { description: null }, { modality: 'text' }, { task: 'v2v' },
    { output: {} }, { output: { node: 'absent', field: 'images' } }, { extra: [] },
    ...[false, [1], [{ node: '9', input: 'text' }], [{ node: '2', input: 'missing' }]].map(prompt => ({ inputs: { prompt } })),
    ...[false, [{}], [{ mediaType: 'image' }]].map(references => ({ inputs: { references } })),
    ...[{ '!': {} }, { x: {} }, { x: { type: 'number' } }].map(extra => ({ extra })),
    { frameSizes: { wide: { width: 2, height: 0 } } }, { numFramesByDurationSec: { 1: -1 } },
    ...[null, {}, { ...skill, name: 'Bad Skill Name!' }, { ...skill, description: ' ' }, { ...skill, content: 1 }]
      .map(promptSkill => ({ promptSkill })),
  ]) expect(() => validate(patch), JSON.stringify(patch)).toThrow()
  const inputs = { references: [{ mediaType: 'image', targets }] }
  expect(validate({
    inputs, modelId: ' example ', durationsSec: [1, -1, 'x'], defaultDurationSec: 1, sizeStep: 8, minReferences: 1,
    promptSkill: skill, extra: {
      x: { type: 'integer', required: true, default: 1, values: [1, 'x', null], min: 1, max: 2, targets },
      other: { type: 'string', targets }, flag: { type: 'boolean', default: true, targets }, text: { type: 'string', default: '', targets },
    },
  })).toMatchObject({ inputs, modelId: 'example', promptSkill: skill, durationsSec: [1], extra: { x: { values: [1, 'x'] } } })
  expect(validate({ inputs: null }).inputs).toEqual({})
  const empty = validate({ inputs: { references: [], seed: [] }, frameSizes: {}, numFramesByDurationSec: {}, extra: {} })
  expect(empty.inputs).toEqual({})
  expect(empty.extra).toBeUndefined()
})

it('reads legacy pairs, ignores broken entries and keeps old data if replacement fails', async () => {
  const root = tempDir()
  const store = new WorkflowStore(root)
  const binding = analyzeWorkflow(IMAGE_GRAPH, { id: 'legacy' }).suggested
  for (const id of ['legacy', 'mismatch', 'broken']) {
    mkdirSync(join(root, id))
    writeFileSync(join(root, id, 'workflow.api.json'), JSON.stringify(IMAGE_GRAPH))
    if (id !== 'broken') writeFileSync(join(root, id, 'manifest.json'), JSON.stringify(binding))
  }
  const original = await store.save(IMAGE_GRAPH, { ...binding, id: 'new' })
  const edited = structuredClone(IMAGE_GRAPH)
  edited['2'].inputs.text = 'a dog'
  const updated = await store.save(edited, original.binding, { overwrite: true })
  expect(updated.stamp).not.toBe(original.stamp)
  // A directory blocking the rename must leave the previous pair intact.
  const blocker = join(root, 'legacy', 'workflow.json')
  mkdirSync(blocker)
  await expect(store.save(edited, binding, { overwrite: true })).rejects.toThrow()
  rmSync(blocker, { recursive: true })
  expect((await store.list()).find(w => w.id === 'legacy')?.graph).toEqual(IMAGE_GRAPH)
  const file = join(root, 'legacy', 'workflow.api.json')
  await expect(new WorkflowStore(file).list()).rejects.toMatchObject({ code: 'ENOTDIR' })
  expect((await store.list()).map(w => w.id)).toEqual(['fasth3-v2', 'legacy', 'new'])
  await expect(store.delete('missing')).rejects.toThrow('does not exist')
  await expect(store.delete('../')).rejects.toThrow('Invalid')
  const disabled = new WorkflowStore()
  expect(await disabled.list()).toHaveLength(1)
  await expect(disabled.delete('new')).rejects.toThrow('not configured')
  await expect(disabled.save(edited, binding)).rejects.toThrow('not configured')
})
