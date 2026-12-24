/** Exercise the provider boundary with real codecs and a controlled ComfyUI response. */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import DvFfmpeg from '@dv/ffmpeg'
import { servesTask, type ModelEntry, type RenderRequest } from '@dv/models'
import type { AssetId } from '@dv/project'
import { expect, it, vi } from 'vitest'
import { FFMPEG, FFPROBE } from '../../api/tests/support.ts'
import {
  analyzeWorkflow, bindGraph, buildModelEntry, ComfyClient, imageRequestProblems, validateExtra, videoModelFacts,
  videoRequestProblems, type ComfyGraph, type ComfyVideoTask, type WorkflowBinding,
} from '../src/index.ts'

const graph = { '1': { class_type: 'EmptyLatentVideo', inputs: { length: 49, width: 640, height: 640 } },
  '2': { class_type: 'SaveVideo', inputs: { video: ['1', 0], fps: 16 } } }
const binding: WorkflowBinding = { id: 'clip', displayName: 'Clip', description: 'Video', modality: 'video',
  task: 't2v', inputs: {}, output: { node: '2', field: 'images' } }
const request: RenderRequest = { prompt: '@[Mia](dv:asset/a1)', seed: 0, references: [], firstFrame: null, lastFrame: null, extra: {} }
const targets = [{ node: '1', input: 'length' }]

function videoEntry(entry: ModelEntry): ModelEntry<ComfyVideoTask> {
  if (!servesTask(entry, ['t2v', 'i2v', 'l2v', 'fl2v', 'ref2v', 'v2v'])) throw new Error('Expected video')
  return entry
}

function fixture(ffmpeg?: Context['dvFfmpeg']) {
  const client = new ComfyClient('http://worker')
  vi.spyOn(client, 'checkReady').mockResolvedValue({ deviceCount: 1 })
  vi.spyOn(client, 'uploadInput').mockImplementation((_bytes, _ext, mime) => Promise.resolve(mime))
  const render = vi.spyOn(client, 'renderArtifact').mockResolvedValue({
    filename: 'clip.mp4', bytes: Buffer.alloc(0), contentType: '', subfolder: '',
  })
  const assets = {
    mediaType: (id: string) => id, get: (id: string) => ({ mime: id }),
    path: (id: string) => id === 'image' ? import.meta.filename : join(import.meta.dirname, '../../../../LICENSE'),
  }
  const entry = (patch: Partial<WorkflowBinding>, source: ComfyGraph = graph) => buildModelEntry({
    id: 'clip', graph: source, binding: { ...binding, ...patch }, builtIn: false, stamp: 'test',
  }, { client, assets: assets as never, ffmpeg: ffmpeg ?? { lastFrame: vi.fn() } as never })
  return { entry, render }
}

it('offers only representable seconds when the frame grid has gaps', async () => {
  const { suggested } = analyzeWorkflow(graph, { objectInfo: {
    EmptyLatentVideo: { input: { required: { length: ['INT', { min: 25, max: 121, step: 24 }] } } },
  } })
  expect(suggested.numFramesByDurationSec).toEqual({ 1: 25, 3: 49, 4: 73, 6: 97, 7: 121 })
  expect(await fixture().entry(suggested).schema()).toMatchObject({ duration_sec: { values: [1, 3, 4, 6, 7] } })
  expect(videoRequestProblems(suggested, { ...request, numFrames: 33 })).toContain('Choose a duration from 1, 3, 4, 6, 7 seconds.')
  const fixed = { ...binding, durationsSec: [3, 5] }
  const frameSizes = { square: { width: 64, height: 64 } }
  expect(videoModelFacts({ ...binding, numFramesByDurationSec: { 1: 16 } }).frameSizes).toBeUndefined()
  expect(videoModelFacts({ ...fixed, frameSizes }).aspectRatios).toEqual(['square'])
  expect(videoModelFacts(fixed).durationsSec).toEqual([3, 5])
  expect(videoRequestProblems(fixed, { ...request, durationSec: 4 })).toHaveLength(1)
  expect(videoRequestProblems(fixed, { ...request, durationSec: 3 })).toEqual([])
})

it('validates frame roles, reference counts and typed uploads for each video task', async () => {
  const image = 'image' as AssetId
  const video = 'video' as AssetId
  const { entry, render } = fixture()
  const both = { firstFrame: image, lastFrame: image }
  for (const [task, media] of [
    ['i2v', { firstFrame: image }], ['l2v', { lastFrame: image }], ['fl2v', both],
    ['v2v', { references: [video] }], ['ref2v', { ...both, references: [image, image] }],
  ] as const) {
    const model = { ...binding, task, inputs: { firstFrame: targets, lastFrame: targets,
      references: [0, 1].map(() => ({ mediaType: 'image' as const, targets })) } }
    const item = videoEntry(entry(model))
    expect(await item.schema()).toHaveProperty('inputs')
    expect(videoRequestProblems(model, request).length).toBeGreaterThan(0)
    const invalid = { ...request, firstFrame: video, lastFrame: video, references: [video, video, video] }
    expect(videoRequestProblems(model, invalid, id => id).length).toBeGreaterThan(0)
    const valid = { ...request, ...media, references: 'references' in media ? [...media.references] : [] }
    expect(await item.validateGenerationRequest(valid)).toEqual([])
    expect(await Array.fromAsync(item.render(valid))).toHaveLength(4)
  }
  expect(render).toHaveBeenCalledTimes(5)
  expect(videoRequestProblems({ ...binding, task: 'v2v' }, { ...request, references: [image] }, id => id)).toHaveLength(1)
  expect(videoRequestProblems({ ...binding, task: 'ref2v' }, { ...request, ...both })).toHaveLength(3)
  expect(await entry({ task: 'ref2v' }).schema()).toMatchObject({ inputs: { reference: { max: 0 } } })
  expect(videoRequestProblems(binding, { ...request, firstFrame: image })).toHaveLength(1)
})

it('matches mixed references by type and prunes an omitted image before a video', async () => {
  const { entry, render } = fixture()
  const image = 'image' as AssetId
  const video = 'video' as AssetId
  const source = { ...graph, still: { class_type: 'LoadImage', inputs: { image: '' } },
    clip: { class_type: 'LoadVideo', inputs: { file: '' } } }
  const item = videoEntry(entry({ task: 'ref2v', minReferences: 0, inputs: { references: [
    { mediaType: 'image', targets: [{ node: 'still', input: 'image' }] },
    { mediaType: 'video', targets: [{ node: 'clip', input: 'file' }] },
  ] } }, source))
  for (const references of [[video], [video, image], [image, video]]) {
    const req = { ...request, references }
    expect(await item.validateGenerationRequest(req)).toEqual([])
    await Array.fromAsync(item.render(req))
    const bound = render.mock.lastCall?.[0]
    expect(bound).toHaveProperty('clip.inputs.file', video)
    if (references.includes(image)) expect(bound).toHaveProperty('still.inputs.image', image)
    else expect(bound).not.toHaveProperty('still')
  }
  await expect(item.validateGenerationRequest({ ...request, references: [video, video] })).resolves.toHaveLength(1)
})

it('removes unused Wan VACE video loaders and their component links before submission', () => {
  const source = { ...graph, '3': { class_type: 'LoadVideo', inputs: { video: 'old.mp4' } },
    '4': { class_type: 'GetVideoComponents', inputs: { video: ['3', 0] } },
    '5': { class_type: 'WanVaceToVideo', inputs: { control_video: ['4', 0], width: 640 } } }
  const result = bindGraph(source, { ...binding,
    inputs: { references: [{ mediaType: 'video', targets: [{ node: '3', input: 'video' }] }] },
  }, {})
  expect(Object.keys(result)).toEqual(['1', '2', '5'])
  expect(result['5']?.inputs).toEqual({ width: 640 })
})

it('exposes and checks extra parameters and image sizes', async () => {
  const extra = {
    a: { type: 'string', targets, required: true, description: 'Mode', values: ['x'], default: 'x' },
    b: { type: 'boolean', targets }, c: { type: 'integer', targets }, d: { type: 'number', targets, min: 1, max: 2 },
  } as const
  const model = { ...binding, extra }
  expect(bindGraph(graph, model, { extra: {} })).toEqual(graph)
  expect(validateExtra(model, {})).toHaveLength(1)
  expect(validateExtra(model, { a: 1, b: 1, c: 0.1, d: Infinity })).toHaveLength(4)
  expect(validateExtra(model, { a: 'y', b: false, c: 2, d: 0 })).toHaveLength(2)
  expect(await fixture().entry(model).schema()).toMatchObject({ extra: { a: { required: true }, d: { min: 1 } } })
  const bad = { ...request, size: { width: 15, height: 12 }, seed: -1, prompt: '' }
  expect(imageRequestProblems(binding, bad)).toHaveLength(3)
  const image = { ...binding, inputs: { frameWidth: targets, frameHeight: targets }, sizeStep: 4 }
  expect(await fixture().entry({ ...image, modality: 'image', task: 't2i' }).schema())
    .toMatchObject({ size: { rule: 'WIDTHxHEIGHT in pixels, multiples of 4' } })
  expect(imageRequestProblems(image, bad)).toHaveLength(3)
  expect(imageRequestProblems(image, { ...request, size: { width: 16, height: 15 } })).toHaveLength(1)
  expect(imageRequestProblems(image, { ...request, size: { width: 16, height: 16 } })).toEqual([])
})

it('converts saved animations and containers to genuine MP4 clips and rejects empty audio', async () => {
  const ctx = new Context()
  const fiber = ctx.plugin(DvFfmpeg, { ffmpegPath: FFMPEG, ffprobePath: FFPROBE, outputLimitBytes: 1_048_576 })
  await fiber.await()
  const dir = await mkdtemp(join(tmpdir(), 'comfy-media-'))
  try {
    const { entry, render } = fixture(ctx.dvFfmpeg)
    const video = videoEntry(entry({ inputs: { prompt: targets } }))
    const file = async (filename: string, ...args: string[]) => {
      const path = join(dir, filename)
      await promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=5:d=1', ...args, path])
      render.mockResolvedValueOnce({ filename, bytes: await readFile(path), contentType: '', subfolder: '' })
    }
    for (const ext of ['webp', 'png', 'gif', 'mov', 'webm', 'mkv']) {
      await file('clip.' + ext, ...ext === 'png' ? ['-f', 'apng'] : [])
      const events = await Array.fromAsync(video.render(request))
      expect(events[1]).toEqual({ kind: 'video_start', mime: 'video/mp4' })
      const chunk = events[2]
      if (chunk?.kind !== 'chunk') throw new Error('Missing video')
      const output = join(dir, 'out.mp4')
      await writeFile(output, chunk.bytes)
      const { stdout } = await promisify(execFile)(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'csv=p=0', output])
      expect(stdout.trim(), ext).toBe('h264,5')
    }
    expect(render.mock.calls[0]?.[0]).toMatchObject({ '1': { inputs: { length: 'Mia' } } })
    const promptSkill = { name: 'demo', description: 'Demo', content: 'Test' }
    const image = entry({ modality: 'image', task: 't2i', modelId: 'example', promptSkill })
    const audio = entry({ modality: 'audio', task: 't2a', promptSkill })
    if (image.modality !== 'image' || audio.modality !== 'audio') throw new Error('Wrong modality')
    expect(await image.facts()).toEqual({ modelId: 'example' })
    expect(await image.schema()).toMatchObject({ seed_supported: false })
    await expect(image.render({ ...request, size: { width: 16, height: 16 } })).rejects.toThrow('fixed size')
    await file('still.webp', '-frames:v', '1')
    expect(await image.render({ ...request, size: null })).toMatchObject({ mime: 'image/png', width: 64 })
    await file('static.webp', '-frames:v', '1')
    expect(await Array.fromAsync(video.render(request))).toHaveLength(4)
    await expect(audio.render({ ...request, prompt: '' })).rejects.toThrow('non-blank')
    vi.spyOn(ctx.dvFfmpeg, 'probe').mockResolvedValueOnce({ durationSec: null } as never)
    const wav = join(dir, 'clip.wav')
    await promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.2', wav])
    render.mockResolvedValueOnce({ filename: 'clip.wav', bytes: await readFile(wav), contentType: '', subfolder: '' })
    await expect(audio.render(request)).rejects.toThrow('empty audio')
  } finally {
    await fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
