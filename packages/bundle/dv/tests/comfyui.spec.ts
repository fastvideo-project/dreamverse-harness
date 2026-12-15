/** Boot the shipped provider and replace only the external ComfyUI worker. */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { COMFYUI_ROUTES, WorkflowStore, type ComfyAnalyzeResult } from '@dv/comfyui'
import { servesTask, type ModelEntry, type RenderRequest } from '@dv/models'
import type { OperationToolValue, ProjectId, RecordId } from '@dv/project'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FFMPEG } from '../../../dv/api/tests/support.ts'
import { bootBundle, type Bundle } from './bundle.ts'

const key = { modality: 'video', task: 't2v', provider: 'comfyui', model: 'fasth3-v2' } as const
const request: RenderRequest = {
  prompt: 'A ferry crosses the bay. Waves lap against the dock.', seed: 123, frameWidth: 768, frameHeight: 1344,
  numFrames: 158, references: [], firstFrame: null, lastFrame: null, extra: {},
}
const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

interface Submission {
  prompt_id: string
  prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>
}

async function readSubmission(incoming: IncomingMessage): Promise<Submission> {
  const chunks: Buffer[] = []
  for await (const chunk of incoming) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Submission
}

async function fakeComfyUi(mode: 'success' | 'rejected' | 'failed' | 'no-output' | 'pending' = 'success') {
  const submissions: Submission[] = []
  const cancelled: string[] = []
  const downloads: URLSearchParams[] = []
  const uploads: Array<{ name: string; subfolder: string }> = []
  const polls = new Map<string, number>()
  const outputsByFile = new Map<string, { bytes: Buffer; contentType: string }>()
  let video: Buffer = Buffer.alloc(0)
  let image: Buffer = Buffer.alloc(0)
  let audio: Buffer = Buffer.alloc(0)
  const server = createServer((incoming, response) => {
    const handle = async () => {
      const url = new URL(incoming.url ?? '', 'http://localhost')
      const json = (body: unknown, code = 200) => response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (url.pathname === '/comfy/system_stats') return json({ system: {}, devices: [{ name: 'cuda:0' }] })
      if (url.pathname === '/comfy/object_info') {
        return json({
          CLIPTextEncode: { input: { required: { text: ['STRING', {}] } } },
          EmptyLatentImage: { input: { required: { width: ['INT', { min: 64, max: 2048 }], height: ['INT', { min: 64, max: 2048 }] } } },
          KSampler: { input: { required: { seed: ['INT', {}], steps: ['INT', { min: 1, max: 50 }] } } },
          SaveImage: { input: { required: {} } },
          SaveAudio: { input: { required: {} } },
          SaveVideo: { input: { required: {} } },
          LoadImage: { input: { required: { image: ['STRING', {}] } } },
          MiniMaxH3ImageToVideo: { input: { required: { prompt: ['STRING', {}], width: ['INT', {}], height: ['INT', {}], length: ['INT', {}] } } },
          RandomNoise: { input: { required: { noise_seed: ['INT', {}] } } },
          EmptyAudio: { input: { required: { duration: ['FLOAT', { min: 0.5, max: 10 }] } } },
        })
      }
      if (url.pathname === '/comfy/upload/image' && incoming.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(chunk as Buffer)
        const text = Buffer.concat(chunks).toString('latin1')
        const nameMatch = /filename="([^"]+)"/.exec(text)
        const name = nameMatch?.[1] ?? 'uploaded.png'
        uploads.push({ name, subfolder: 'dreamverse' })
        return json({ name, subfolder: 'dreamverse', type: 'input' })
      }
      if (url.pathname === '/comfy/prompt' && incoming.method === 'POST') {
        const submission = await readSubmission(incoming)
        submissions.push(submission)
        if (mode === 'rejected') return json({ error: { message: 'Prompt validation failed' }, node_errors: {
          '105:6': { errors: [{ details: 'Checkpoint is missing' }] },
        } }, 400)
        return json({ prompt_id: submission.prompt_id })
      }
      if (url.pathname.startsWith('/comfy/history/')) {
        const id = url.pathname.split('/').at(-1) ?? ''
        const count = (polls.get(id) ?? 0) + 1
        polls.set(id, count)
        if (mode === 'pending' || (mode === 'success' && count === 1)) return json({})
        if (mode === 'failed') return json({ [id]: { status: { status_str: 'error', messages: [
          ['execution_start', {}], ['execution_error', { exception_message: 'CUDA out of memory' }],
        ] } } })
        const submitted = submissions.find(s => s.prompt_id === id)?.prompt ?? {}
        const saveImageNode = Object.entries(submitted).find(([, n]) => n.class_type === 'SaveImage')?.[0]
        const saveAudioNode = Object.entries(submitted).find(([, n]) => n.class_type === 'SaveAudio')?.[0]
        const saveVideoNode = Object.entries(submitted).find(([, n]) => n.class_type === 'SaveVideo')?.[0] ?? '92'
        if (saveImageNode !== undefined) {
          const filename = `${id}.png`
          outputsByFile.set(filename, { bytes: image, contentType: 'image/png' })
          return json({ [id]: { status: { status_str: 'success', completed: true }, outputs: {
            [saveImageNode]: { images: [{ filename, subfolder: 'dv', type: 'output' }] },
          } } })
        }
        if (saveAudioNode !== undefined) {
          const filename = `${id}.wav`
          outputsByFile.set(filename, { bytes: audio, contentType: 'audio/wav' })
          return json({ [id]: { status: { status_str: 'success', completed: true }, outputs: {
            [saveAudioNode]: { audio: [{ filename, subfolder: 'dv', type: 'output' }] },
          } } })
        }
        return json({ [id]: { status: { status_str: 'success', completed: true }, outputs: {
          '91': { images: [{ filename: 'unrelated.mp4', subfolder: 'elsewhere', type: 'output' }] },
          ...mode === 'no-output' ? {} : { [saveVideoNode]: { images: [{ filename: `${id} & video.mp4`, subfolder: 'video/DreamVerse', type: 'output' }] } },
        } } })
      }
      if (url.pathname === '/comfy/view') {
        downloads.push(url.searchParams)
        const filename = url.searchParams.get('filename') ?? ''
        const found = outputsByFile.get(filename)
        if (found !== undefined) return response.writeHead(200, { 'content-type': found.contentType }).end(found.bytes)
        return response.writeHead(200, { 'content-type': 'video/mp4' }).end(video)
      }
      const cancel = /^\/comfy\/api\/jobs\/([^/]+)\/cancel$/.exec(url.pathname)
      if (cancel?.[1] !== undefined && incoming.method === 'POST') {
        cancelled.push(cancel[1])
        return json({ cancelled: true })
      }
      return json({ error: { message: 'Unknown endpoint' } }, 404)
    }
    void handle().catch((error: unknown) => response.writeHead(500).end(String(error)))
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const close = (): Promise<void> => new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve()
      else reject(error)
    })
    server.closeAllConnections()
  })
  disposers.push(async () => { if (server.listening) await close() })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/comfy`
  vi.stubEnv('DV_COMFYUI_URL', baseUrl)
  return {
    baseUrl, submissions, cancelled, downloads, uploads, polls, close,
    setVideo: (bytes: Buffer) => { video = bytes },
    setImage: (bytes: Buffer) => { image = bytes },
    setAudio: (bytes: Buffer) => { audio = bytes },
  }
}

function toolCaller(ctx: Bundle['ctx'], timeoutMs = 20_000) {
  const signal = AbortSignal.timeout(timeoutMs)
  return async (name: string, args: Record<string, unknown>) => {
    const result = await ctx.tools.execute({ callId: ToolCallId(name), name, arguments: args, signal })
    if (result.isError) throw new Error(result.error.message)
    return result.value
  }
}

async function bootComfyUi(legacy = false): Promise<Bundle & { entry: ModelEntry<'t2v'>; routes: Map<string, ConnectionFetchRoute> }> {
  const home = mkdtempSync(join(tmpdir(), 'dv-comfyui-home-'))
  disposers.push(async () => { rmSync(home, { recursive: true, force: true }) })
  vi.stubEnv('DSH_HOME', home)
  if (legacy) {
    const dir = join(home, 'dreamverse-comfyui-workflows')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), '{"baseUrl":""}')
  }
  const routes = new Map<string, ConnectionFetchRoute>()
  const fakeConnection = {
    name: 'fake-connection',
    apply(ctx: { provide: (name: string, service: unknown) => void }) {
      ctx.provide('connection', {
        fetch: {
          register: (route: ConnectionFetchRoute) => {
            routes.set(route.path, route)
            return () => { routes.delete(route.path); return Promise.resolve() }
          },
        },
      })
    },
  }
  const bundle = await bootBundle({ connection: fakeConnection })
  disposers.push(bundle.dispose)
  const entry = bundle.ctx.dvModels.list(key).find(model => model.model === key.model)
  if (entry === undefined || !servesTask(entry, ['t2v'])) throw new Error('The bundle did not register the ComfyUI workflow.')
  return { ...bundle, entry, routes }
}

describe('ComfyUI in the DreamVerse bundle', () => {
  it('renders two takes through the model catalog and saves the returned MP4 and final frame', async () => {
    const fake = await fakeComfyUi()
    const { ctx, dir, entry, services } = await bootComfyUi()
    expect(entry).toMatchObject({ ...key, displayName: 'FastH3 V2 (ComfyUI)' })
    const videoPath = join(dir, 'fake-comfyui.mp4')
    await promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=24', '-f', 'lavfi', '-i',
      'sine=frequency=440', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath])
    const video = await readFile(videoPath)
    fake.setVideo(video)
    expect(await entry.schema()).toEqual({ duration_sec: { min: 5, max: 15 }, aspect_ratios: ['16:9', '9:16'],
      resolutions: ['768p'], inputs: {}, extra: {} })
    services.chats.open('anonymous', await ctx.dvProject.newProjectFolder('comfyui'))
    const call = toolCaller(ctx)
    const { project_id: project } = await call('dv_proj_create', { title: 'ComfyUI' }) as { project_id: ProjectId }
    for (const aspect_ratio of ['9:16', '16:9']) {
      const { record, status } = await call('dv_shot_render', {
        ...key, prompt: request.prompt, seed: request.seed, duration_sec: 6, aspect_ratio, reason: 'Render a test shot',
      }) as OperationToolValue
      expect(status).toBe('done')
      const take = ctx.dvProject.getRecord(project, record as RecordId)
      expect(take).toMatchObject({ operation: 'shot.render', status: 'done', report: { ...key, num_frames: 158, seed: 123 } })
      const [asset, frame] = take.outputs
      if (asset === undefined || frame === undefined) throw new Error('The take is missing its assets.')
      const savedVideo = ctx.dvAssetPool.path(asset)
      expect(await readFile(savedVideo)).toEqual(video)
      expect((await ctx.dvFfmpeg.probe(savedVideo)).hasAudio).toBe(true)
      expect((await readFile(ctx.dvAssetPool.path(frame))).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    }
    expect(fake.submissions).toHaveLength(2)
    const ids = fake.submissions.map(submission => submission.prompt_id)
    expect(new Set(ids).size).toBe(2)
    expect([...fake.polls.values()]).toEqual([2, 2])
    for (const [index, { prompt, prompt_id: id }] of fake.submissions.entries()) {
      expect(prompt['105:104']?.inputs).toMatchObject({ prompt: request.prompt, length: 158,
        width: index === 0 ? 768 : 1344, height: index === 0 ? 1344 : 768 })
      expect(prompt['105:15']?.inputs.noise_seed).toBe(123)
      expect(prompt['92']?.inputs).toMatchObject({ format: 'mp4', 'format.codec': 'h264' })
      expect(Object.fromEntries(fake.downloads[index] ?? [])).toEqual({ filename: `${id} & video.mp4`,
        subfolder: 'video/DreamVerse', type: 'output' })
    }
    const fiber = [...ctx.loader.entries()].find(row => row.options.name.endsWith('/dv-comfyui.mjs'))?.fiber
    if (fiber === undefined) throw new Error('The ComfyUI provider has no loader entry.')
    await fiber.dispose()
    expect(ctx.dvModels.list({ provider: 'comfyui' })).toEqual([])
  })

  it('dynamically imports user t2i, t2a, and i2v workflows into dvModels and renders all three through DreamVerse tools', async () => {
    const fake = await fakeComfyUi()
    const { ctx, dir, services, routes } = await bootComfyUi()
    const analyzeRoute = routes.get(COMFYUI_ROUTES.analyze)!
    const workflowsRoute = routes.get(COMFYUI_ROUTES.workflows)!

    // Generate fixture PNG, WAV, and MP4 via ffmpeg.
    const pngPath = join(dir, 'fixture.png')
    const wavPath = join(dir, 'fixture.wav')
    const mp4Path = join(dir, 'fixture.mp4')
    await Promise.all([
      promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', pngPath]),
      promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', wavPath]),
      promisify(execFile)(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4Path]),
    ])
    fake.setImage(await readFile(pngPath))
    fake.setAudio(await readFile(wavPath))
    fake.setVideo(await readFile(mp4Path))

    const analyzeAndSave = async (filename: string, graph: unknown) => {
      const analyzeRes = await analyzeRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows/analyze', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename, graph }),
      }))
      expect(analyzeRes.status).toBe(200)
      const analyzed = await analyzeRes.json() as ComfyAnalyzeResult
      const saveRes = await workflowsRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ graph: analyzed.graph, binding: analyzed.suggested }),
      }))
      expect(saveRes.status).toBe(201)
      return analyzed.suggested
    }

    // 1. Upload t2i workflow -> registers immediately in dvModels (image/t2i/comfyui/my-t2i).
    const t2iGraph = {
      '1': { class_type: 'CLIPTextEncode', inputs: { text: 'default' } },
      '2': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512 } },
      '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 10, positive: ['1', 0], latent_image: ['2', 0] } },
      '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    }
    const t2iBinding = await analyzeAndSave('my-t2i.json', t2iGraph)
    expect(t2iBinding).toMatchObject({ id: 'my-t2i', modality: 'image', task: 't2i' })

    // 2. Upload t2a workflow -> registers immediately in dvModels (audio/t2a/comfyui/my-t2a).
    const t2aGraph = {
      '1': { class_type: 'EmptyAudio', inputs: { duration: 1.5 }, _meta: { title: 'dv:extra:duration' } },
      '2': { class_type: 'SaveAudio', inputs: { audio: ['1', 0] } },
    }
    const t2aBinding = await analyzeAndSave('my-t2a.json', t2aGraph)
    expect(t2aBinding).toMatchObject({ id: 'my-t2a', modality: 'audio', task: 't2a' })

    // 3. Upload i2v workflow -> registers immediately in dvModels (video/i2v/comfyui/my-i2v).
    const i2vGraph = {
      '1': { class_type: 'LoadImage', inputs: { image: 'placeholder.png' } },
      '2': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: '', width: 1344, height: 768, length: 124, first_frame: ['1', 0] } },
      '3': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
      '4': { class_type: 'SaveVideo', inputs: { video: ['2', 0] } },
    }
    const i2vBinding = await analyzeAndSave('my-i2v.json', i2vGraph)
    expect(i2vBinding).toMatchObject({ id: 'my-i2v', modality: 'video', task: 'i2v' })

    // Verify all 4 entries appear in dvModels catalog immediately (drives composer & dv_models_list).
    const catalog = await ctx.dvModels.catalog()
    const keys = catalog.filter(e => e['provider'] === 'comfyui')
      .map(e => [e['modality'], e['task'], e['model']].map(v => typeof v === 'string' ? v : '').join('/'))
    expect(keys).toEqual(['video/t2v/fasth3-v2', 'image/t2i/my-t2i', 'audio/t2a/my-t2a', 'video/i2v/my-i2v'])

    // Render all 3 user workflows via DreamVerse's real generation tools!
    services.chats.open('anonymous', await ctx.dvProject.newProjectFolder('comfyui-dynamic'))
    const call = toolCaller(ctx)
    const { project_id: project } = await call('dv_proj_create', { title: 'Dynamic ComfyUI' }) as { project_id: ProjectId }

    const imgRun = await call('dv_image_generate', {
      modality: 'image', task: 't2i', provider: 'comfyui', model: 'my-t2i',
      prompt: 'A red lighthouse at dusk', size: '768x512', seed: 42, reason: 'Test user t2i',
    }) as OperationToolValue
    expect(imgRun.status).toBe('done')
    const imgAsset = ctx.dvProject.getRecord(project, imgRun.record as RecordId).outputs[0]!
    expect(ctx.dvAssetPool.get(imgAsset)).toMatchObject({ mime: 'image/png', width: 64, height: 64 })

    const audRun = await call('dv_audio_generate', {
      modality: 'audio', task: 't2a', provider: 'comfyui', model: 'my-t2a',
      prompt: 'Gentle rain on tin roof', extra: { duration: 1 }, reason: 'Test user t2a',
    }) as OperationToolValue
    expect(audRun.status).toBe('done')
    const audAsset = ctx.dvProject.getRecord(project, audRun.record as RecordId).outputs[0]!
    expect(ctx.dvAssetPool.get(audAsset).mime).toBe('audio/wav')

    const i2vRun = await call('dv_shot_render', {
      modality: 'video', task: 'i2v', provider: 'comfyui', model: 'my-i2v',
      prompt: 'Camera pushes toward the lighthouse', inputs: { first_frame: imgAsset }, seed: 77, duration_sec: 5, reason: 'Test user i2v',
    }) as OperationToolValue
    expect(i2vRun.status).toBe('done')
    expect(fake.uploads).toHaveLength(1)
    const i2vSub = fake.submissions.at(-1)!
    expect(String(i2vSub.prompt['1']?.inputs['image'])).toMatch(/^dreamverse\/.+\.png$/)

    // Deleting a user workflow removes it immediately from dvModels.
    const deleteRoute = routes.get(COMFYUI_ROUTES.deleteWorkflow)!
    const delRes = await deleteRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'my-t2i' }),
    }))
    expect(delRes.status).toBe(200)
    expect(ctx.dvModels.list({ provider: 'comfyui' }).filter(entry => entry.model === 'my-t2i')).toEqual([])
  })

  it('reports bad shot inputs, then reports the unavailable worker', async () => {
    const fake = await fakeComfyUi()
    const { entry } = await bootComfyUi()
    expect(await entry.validateGenerationRequest(request)).toEqual([])
    const invalid = { ...request, prompt: ' ', firstFrame: 'asset' as NonNullable<RenderRequest['firstFrame']>,
      frameWidth: 10, numFrames: 5, seed: -1, extra: { steps: 8 } }
    expect(await entry.validateGenerationRequest(invalid)).toEqual([
      'A non-blank prompt is required.', 'This text-to-video workflow accepts a prompt with no media inputs.',
      'Frame size must be 1344×768 or 768×1344.', 'Choose a whole-second duration from 5 to 15 seconds.',
      'Seed must be a nonnegative safe integer.', 'This workflow accepts no extra parameters. Remove steps.',
    ])
    await expect(Array.fromAsync(entry.render(invalid))).rejects.toThrow('A non-blank prompt is required.')
    expect(fake.submissions).toHaveLength(0)
    await fake.close()
    await expect(entry.facts()).rejects.toThrow('could not be reached (system_stats)')
    await expect(entry.schema()).rejects.toThrow('could not be reached (system_stats)')
  })

  it.each([
    ['rejected', 'Checkpoint is missing in node 105:6'], ['failed', 'CUDA out of memory'], ['no-output', 'did not save one video at output node 92'],
  ] as const)('reports %s renders without downloading another output', async (mode, failure) => {
    const fake = await fakeComfyUi(mode)
    const { entry } = await bootComfyUi()
    await expect(Array.fromAsync(entry.render(request))).rejects.toThrow(failure)
    expect(fake.submissions).toHaveLength(1)
    expect(fake.downloads).toEqual([])
  })

  it('aborts a pending render by sending the submitted job ID', async () => {
    const fake = await fakeComfyUi('pending')
    const { entry } = await bootComfyUi()
    const controller = new AbortController()
    const reason = new Error('Cancelled by the project')
    const result = expect(Array.fromAsync(entry.render(request, controller.signal))).rejects.toBe(reason)
    await vi.waitFor(() => { expect(fake.polls.size).toBe(1) })
    controller.abort(reason)
    await result
    expect(fake.cancelled).toEqual(fake.submissions.map(submission => submission.prompt_id))
    expect(fake.downloads).toEqual([])
  })
})

const realUrl = process.env.DV_COMFYUI_REAL_URL
it.skipIf(!realUrl)('renders built-in FastH3 V2 and dynamically uploaded t2i, t2a, and i2v workflows on the live ComfyUI worker', async () => {
  vi.stubEnv('DV_COMFYUI_URL', realUrl)
  const { ctx, services, routes } = await bootComfyUi()
  const statusRoute = routes.get(COMFYUI_ROUTES.status)!
  const analyzeRoute = routes.get(COMFYUI_ROUTES.analyze)!
  const workflowsRoute = routes.get(COMFYUI_ROUTES.workflows)!

  // 1. Verify live worker status reports GPUs.
  const statusRes = await statusRoute.fetch(new Request('http://localhost/api/dv/comfyui/status'))
  expect(statusRes.status).toBe(200)
  expect(await statusRes.json()).toMatchObject({ configured: true, reachable: true })

  services.chats.open('anonymous', await ctx.dvProject.newProjectFolder('comfyui-live'))
  const signal = AbortSignal.timeout(540_000)
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await ctx.tools.execute({ callId: ToolCallId(name), name, arguments: args, signal })
    if (result.isError) throw new Error(result.error.message)
    return result.value
  }
  const { project_id: project } = await call('dv_proj_create', { title: 'ComfyUI live smoke' }) as { project_id: ProjectId }

  // 2. Upload a custom Image (t2i) workflow via analyze -> save, verify it enters dvModels, and run dv_image_generate.
  const liveT2iGraph = {
    '1': { class_type: 'EmptyImage', inputs: { width: 512, height: 512, batch_size: 1, color: 3368652 } },
    '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'video/DreamVerse/live_t2i', images: ['1', 0] } },
  }
  const t2iAnalyzed = await (await analyzeRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'live-solid-image.json', graph: liveT2iGraph }),
  }))).json() as ComfyAnalyzeResult
  expect(t2iAnalyzed.missingNodes).toEqual([])
  expect(t2iAnalyzed.suggested).toMatchObject({ id: 'live-solid-image', modality: 'image', task: 't2i' })
  expect((await workflowsRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graph: t2iAnalyzed.graph, binding: t2iAnalyzed.suggested }),
  }))).status).toBe(201)

  const imgOut = await call('dv_image_generate', {
    modality: 'image', task: 't2i', provider: 'comfyui', model: 'live-solid-image',
    prompt: 'Deep ocean blue background', size: '640x384', seed: 1, reason: 'Verify live user t2i workflow',
  }) as OperationToolValue
  expect(imgOut.status).toBe('done')
  const liveImgAsset = ctx.dvProject.getRecord(project, imgOut.record as RecordId).outputs[0]!
  expect(ctx.dvAssetPool.get(liveImgAsset)).toMatchObject({ mime: 'image/png', width: 640, height: 384 })

  // 3. Upload a custom Audio (t2a) workflow via analyze -> save, verify FLAC -> WAV + duration, and run dv_audio_generate.
  const liveT2aGraph = {
    '1': { class_type: 'EmptyAudio', inputs: { duration: 1.5, sample_rate: 44100, channels: 2 }, _meta: { title: 'dv:extra:duration' } },
    '2': { class_type: 'SaveAudio', inputs: { filename_prefix: 'video/DreamVerse/live_t2a', audio: ['1', 0] } },
  }
  const t2aAnalyzed = await (await analyzeRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'live-empty-audio.json', graph: liveT2aGraph }),
  }))).json() as ComfyAnalyzeResult
  expect(t2aAnalyzed.missingNodes).toEqual([])
  expect(t2aAnalyzed.suggested).toMatchObject({ id: 'live-empty-audio', modality: 'audio', task: 't2a' })
  expect((await workflowsRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graph: t2aAnalyzed.graph, binding: t2aAnalyzed.suggested }),
  }))).status).toBe(201)

  const audOut = await call('dv_audio_generate', {
    modality: 'audio', task: 't2a', provider: 'comfyui', model: 'live-empty-audio',
    prompt: 'Two seconds of room tone', extra: { duration: 2 }, reason: 'Verify live user t2a workflow',
  }) as OperationToolValue
  expect(audOut.status).toBe('done')
  const liveAudAsset = ctx.dvProject.getRecord(project, audOut.record as RecordId).outputs[0]!
  expect(ctx.dvAssetPool.get(liveAudAsset).mime).toBe('audio/wav')
  expect(ctx.dvAssetPool.get(liveAudAsset).duration_sec).toBeCloseTo(2, 0)

  // 4. Verify all live models appear in dv_models_list.
  const listed = await call('dv_models_list', { provider: 'comfyui' }) as Array<{ modality: string; task: string; model: string }>
  expect(listed.map(m => `${m.modality}/${m.task}/${m.model}`)).toEqual(expect.arrayContaining([
    'video/t2v/fasth3-v2', 'image/t2i/live-solid-image', 'audio/t2a/live-empty-audio',
  ]))

  // 5. Render built-in FastH3 V2 (video/t2v) on the live GPU.
  const { record, status } = await call('dv_shot_render', {
    ...key, prompt: request.prompt, seed: request.seed, duration_sec: 5, reason: 'Check the live ComfyUI worker',
  }) as OperationToolValue
  expect(status).toBe('done')
  const [video, frame] = ctx.dvProject.getRecord(project, record as RecordId).outputs
  if (video === undefined || frame === undefined) throw new Error('The take is missing its assets.')
  expect(await ctx.dvFfmpeg.probe(ctx.dvAssetPool.path(video))).toMatchObject({ width: 1344, height: 768, hasAudio: true })
  expect((await readFile(ctx.dvAssetPool.path(frame))).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')

  // 6. Upload a custom FastH3 V2 I2V workflow (video/i2v) using LoadImage -> MiniMaxH3ImageToVideo.first_frame
  //    and render it using the real last frame from step 5!
  const fasth3Raw = JSON.parse(await readFile(new URL('../../../dv/comfyui/src/fasth3-v2.api.json', import.meta.url), 'utf8')) as Record<string, { class_type: string; inputs: Record<string, unknown> }>
  const i2vGraph = {
    ...fasth3Raw,
    '200': { class_type: 'LoadImage', inputs: { image: 'placeholder.png' } },
    '105:104': {
      ...fasth3Raw['105:104']!,
      inputs: { ...fasth3Raw['105:104']!.inputs, first_frame: ['200', 0] },
    },
  }
  const i2vAnalyzed = await (await analyzeRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'fasth3-v2-i2v.json', graph: i2vGraph }),
  }))).json() as ComfyAnalyzeResult
  expect(i2vAnalyzed.missingNodes).toEqual([])
  expect(i2vAnalyzed.suggested).toMatchObject({ id: 'fasth3-v2-i2v', modality: 'video', task: 'i2v' })
  expect((await workflowsRoute.fetch(new Request('http://localhost/api/dv/comfyui/workflows', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graph: i2vAnalyzed.graph, binding: i2vAnalyzed.suggested }),
  }))).status).toBe(201)

  const i2vOut = await call('dv_shot_render', {
    modality: 'video', task: 'i2v', provider: 'comfyui', model: 'fasth3-v2-i2v',
    prompt: 'The ferry continues smoothly across the calm bay.', inputs: { first_frame: frame },
    seed: 456, duration_sec: 5, reason: 'Verify live user i2v workflow with uploaded first frame',
  }) as OperationToolValue
  expect(i2vOut.status).toBe('done')
  const [i2vVideo, i2vFrame] = ctx.dvProject.getRecord(project, i2vOut.record as RecordId).outputs
  if (i2vVideo === undefined || i2vFrame === undefined) throw new Error('The I2V take is missing its assets.')
  expect(await ctx.dvFfmpeg.probe(ctx.dvAssetPool.path(i2vVideo))).toMatchObject({ width: 1344, height: 768, hasAudio: true })
  expect((await readFile(ctx.dvAssetPool.path(i2vFrame))).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
}, 600_000)

it('uses live Cordis config, rejects invalid skills before saving and discards stale library reads', async () => {
  const worker = await fakeComfyUi()
  const { ctx, routes } = await bootComfyUi(true)
  const provider = [...ctx.loader.entries()].find(row => row.options.id === 'dv-comfyui')!
  const original = provider.options.config as Record<string, unknown>
  const update = (patch: object) => provider.update({ config: { ...original, ...patch } })
  const models = () => ctx.dvModels.list({ provider: 'comfyui' })
  const call = async (route: keyof typeof COMFYUI_ROUTES, body?: object | string, status = 200) => {
    const path = COMFYUI_ROUTES[route]
    const response = await routes.get(path)!.fetch(new Request('http://localhost' + path, body === undefined ? {} : {
      method: 'POST', body: body instanceof FormData || typeof body === 'string' ? body : Buffer.from(JSON.stringify(body)),
    }))
    const data: unknown = await response.json()
    expect(response.status, JSON.stringify(data).slice(0, 200)).toBe(status)
    return data
  }
  expect(await call('status')).toMatchObject({ reachable: true, deviceCount: 1 })
  expect(await call('workflows')).toMatchObject({ baseUrl: worker.baseUrl })
  for (const bad of ['{', [], {}, { baseUrl: 'file:///bad' }]) await call('status', bad, 400)
  expect(await call('status', { baseUrl: '' })).toMatchObject({ configured: false })
  const graph = { '1': { class_type: 'SaveImage', inputs: { filename_prefix: 'aaaa' } } }
  const raw = JSON.stringify(graph)
  const { suggested: binding } = await call('analyze', { raw, id: 'demo', displayName: 'Demo', baseUrl: '' }) as ComfyAnalyzeResult
  const form = new FormData()
  await call('analyze', form, 400)
  form.set('file', new File([raw], 'custom.json'))
  expect(await call('analyze', form)).toMatchObject({ suggested: { id: 'custom' } })
  form.set('baseUrl', worker.baseUrl)
  form.set('displayName', ' Demo ')
  form.set('id', ' demo ')
  expect(await call('analyze', form)).toMatchObject({ suggested: { id: 'demo' } })
  const oversized = 'x'.repeat(16 * 1024 * 1024 + 1)
  form.set('file', new File([oversized], 'big.json'))
  await call('analyze', form, 400)
  await call('analyze', { raw: oversized }, 400)
  await call('workflows', { graph, binding: { ...binding,
    promptSkill: { name: 'Bad Skill Name!', description: 'desc', content: 'text' } } }, 400)
  expect(await call('workflows')).toMatchObject({ workflows: [{ id: 'fasth3-v2' }] })
  expect(models()).toHaveLength(1)
  await call('workflows', { graph, binding }, 201)
  await call('workflows', { graph, binding }, 409)
  const before = models().find(m => m.model === 'demo')
  expect(before).toBeDefined()
  graph['1'].inputs.filename_prefix = 'bbbb'
  await call('workflows', { graph, binding, overwrite: true })
  expect(models().find(m => m.model === 'demo')).not.toBe(before)
  vi.spyOn(WorkflowStore.prototype, 'delete').mockRejectedValueOnce('storage offline')
  expect(await call('deleteWorkflow', { id: 'demo' }, 400)).toEqual({ error: 'storage offline' })
  vi.restoreAllMocks()
  await call('deleteWorkflow', {}, 400)
  await call('deleteWorkflow', { id: 'missing' }, 404)

  const held = Promise.withResolvers<Awaited<ReturnType<WorkflowStore['list']>>>()
  const list = vi.spyOn(WorkflowStore.prototype, 'list').mockReturnValueOnce(held.promise)
  try {
    await update({ disabledWorkflows: ['demo'] })
    expect(list).toHaveBeenCalled()
    await update({ disabledWorkflows: ['fasth3-v2'] })
    await vi.waitFor(() => { expect(models().map(m => m.model)).toEqual(['demo']) })
  } finally {
    list.mockRestore()
    held.resolve([])
  }
  expect(await call('workflows')).toMatchObject({ disabledWorkflows: ['fasth3-v2'] })
  expect(models().map(m => m.model)).toEqual(['demo'])
  await update({ baseUrl: '' })
  await vi.waitFor(() => { expect(models()).toEqual([]) })
  expect(await call('workflows')).toMatchObject({ baseUrl: null })
  await update({ baseUrl: worker.baseUrl })
  await vi.waitFor(() => { expect(models()).toHaveLength(2) })
  await worker.close()
  expect(await call('status')).toMatchObject({ reachable: false })
  expect(await call('analyze', graph)).toMatchObject({ graph })
  await provider.fiber!.dispose()
  expect(models()).toEqual([])
})
