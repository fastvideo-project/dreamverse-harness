/**
 * The `t2a` entries of the FastVideo provider plugin in a REAL composition: a test-only `cordis.yml` boots the DSH skill
 * and tool registries, Project, ffmpeg, the asset pool, the model catalog, the Audio component and the plugin through the
 * Loader. The FastVideo server is the only fake: it answers `GET /v1/model_info` and `POST /v1/videos/sync` as a
 * FastVideo server with a Stable Audio workload does. An opt-in test renders a clip on a running server named by
 * `DV_FASTVIDEO_AUDIO_TEST_URL`, with the served alias named by `DV_FASTVIDEO_AUDIO_TEST_MODEL`.
 */
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import DvAssetPool from '@dv/asset-pool'
import DvAudioGenerate, { type AudioRequest } from '@dv/audio-generate'
import DvFfmpeg from '@dv/ffmpeg'
import DvModels, { servesTask, type ModelEntry } from '@dv/models'
import DvProject, { type AssetId, type OperationToolValue, type ProjectId, type RecordId } from '@dv/project'
import { afterEach, describe, expect, it } from 'vitest'
import { chatProject, provideChatServices } from '../../project/tests/workspaces.ts'
import * as FastVideo from '../src/index.ts'

const KEY = { modality: 'audio', task: 't2a', provider: 'fastvideo', model: 'stable-audio-open-1.0' } as const
const REAL_URL = process.env['DV_FASTVIDEO_AUDIO_TEST_URL']
const REAL_MODEL = process.env['DV_FASTVIDEO_AUDIO_TEST_MODEL'] ?? 'stable-audio'
const REFUSAL_END = 'Nothing was generated; change the inputs or params, then call again.'
const CANNOT = 'Model audio/t2a/fastvideo/stable-audio-open-1.0 cannot generate this: '

/**
 * A 16-bit PCM WAV file of silence, as Stable Audio returns it: 44.1 kHz stereo.
 * @param seconds - the length of the `data` chunk.
 * @returns the bytes.
 */
function wav(seconds: number): Buffer {
  const byteRate = 44_100 * 2 * 2
  const size = Math.round(seconds * byteRate)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(36 + size, 4)
  header.write('WAVEfmt ', 8, 'latin1')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(44_100, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'latin1')
  header.writeUInt32LE(size, 40)
  return Buffer.concat([header, Buffer.alloc(size)])
}

/** One answer of the fake server, or `hang` to hold the request until the client closes it. */
type Answer = { status: number; headers: Record<string, string>; body: string | Buffer } | 'hang'

/** A fake FastVideo audio server. */
interface FakeServer {
  url: string
  answers: { info: Answer; render: Answer }
  /** The JSON bodies of the `POST /v1/videos/sync` requests, in order. */
  readonly bodies: Array<Record<string, unknown>>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** An OpenAI error answer, as FastVideo sends it. */
function errorAnswer(status: number, message: string): Answer {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { message, type: 'server_error', param: null, code: status } }) }
}

/**
 * Start a fake FastVideo server with a Stable Audio workload on a free loopback port.
 * @param served - the alias that `GET /v1/model_info` reports.
 * @returns the server; it answers every render with a 2.5-second clip until a test changes `answers`.
 */
async function startFake(served = 'stable-audio'): Promise<FakeServer> {
  const fake: FakeServer = {
    url: '', bodies: [],
    answers: {
      info: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model_path: 'FastVideo/stable-audio-open-1.0-Diffusers', served_model_name: served, video_output_capabilities: null, lora: null }) },
      render: { status: 200, headers: { 'content-type': 'audio/wav', 'x-inference-time-s': '6.100' }, body: wav(2.5) },
    },
  }
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const parts: Buffer[] = []
    request.on('data', (part: Buffer) => { parts.push(part) })
    request.on('end', () => {
      const route = `${String(request.method)} ${String(request.url)}`
      if (route === 'POST /v1/videos/sync') fake.bodies.push(JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>)
      const answer = route === 'GET /v1/model_info' ? fake.answers.info : route === 'POST /v1/videos/sync' ? fake.answers.render : errorAnswer(404, 'Not Found')
      if (answer === 'hang') return
      response.writeHead(answer.status, { ...answer.headers, connection: 'close' })
      response.end(answer.body)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  fake.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return fake
}

/** A loopback URL where no server listens. */
async function closedUrl(): Promise<string> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return `http://127.0.0.1:${String(port)}`
}

/** The plugins the fixture rows resolve through `globalThis`, because Node imports the rows outside Vite. */
const PLUGINS = {
  SkillRegistry, SystemPrompt, ToolRuntime, DvProject, DvFfmpeg, DvAssetPool, DvModels, DvAudioGenerate,
  FastVideo: { name: FastVideo.name, inject: FastVideo.inject, Config: FastVideo.Config, apply: FastVideo.apply },
}

/** The booted composition and a project whose folder chat session `s1` runs in. */
interface Fixture {
  ctx: Context
  project: ProjectId
  entry(): ModelEntry<'t2a'>
  tool(name: string, args: Record<string, unknown>): Promise<ToolExecutionResult>
  /** Dispose the `dv-fastvideo` row alone. */
  disposePlugin(): Promise<void>
}

/**
 * Boot the composition from a test-only `cordis.yml` whose `dv-fastvideo` row configures audio models only.
 * @param audioModels - the server of each audio model, by model name.
 * @returns the fixture; `afterEach` disposes it.
 */
async function start(audioModels: Record<string, FastVideo.Config['audioModels'][string]>): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'dv-fastvideo-audio-'))
  const globals = globalThis as typeof globalThis & { __dvFastVideoAudio?: typeof PLUGINS }
  globals.__dvFastVideoAudio = PLUGINS
  const rows: string[] = []
  const row = (id: string, key: keyof typeof PLUGINS, config: string[] = []): void => {
    writeFileSync(join(dir, `${id}.mjs`), `export default globalThis.__dvFastVideoAudio.${key}\n`)
    rows.push(`- id: ${id}`, `  name: ${pathToFileURL(join(dir, `${id}.mjs`)).href}`, ...config.length === 0 ? [] : ['  config:', ...config.map(line => `    ${line}`)])
  }
  row('skills', 'SkillRegistry')
  row('system-prompt', 'SystemPrompt')
  row('tools', 'ToolRuntime')
  row('dv-project', 'DvProject', [`projectsFolder: ${join(dir, 'projects')}`])
  row('dv-ffmpeg', 'DvFfmpeg', ['ffmpegPath: ffmpeg', 'ffprobePath: ffprobe'])
  row('dv-asset-pool', 'DvAssetPool')
  row('dv-models', 'DvModels')
  row('dv-audio-generate', 'DvAudioGenerate')
  row('dv-fastvideo', 'FastVideo', ['models: {}', `audioModels: ${JSON.stringify(audioModels)}`])
  writeFileSync(join(dir, 'cordis.yml'), `${rows.join('\n')}\n`)
  const ctx = new Context()
  const services = provideChatServices(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(dir, 'cordis.yml')).href } })
  await ctx.loader.await()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const origin = { actor: 'user' as const, surface: 'api' as const, session: null, turn: null, tool_call: null, intent: 'create' }
  const project = await chatProject(ctx.dvProject, services, 'sound', origin)
  let calls = 0
  return {
    ctx, project,
    entry() {
      const entry = ctx.dvModels.get(KEY)
      if (entry === undefined || !servesTask(entry, ['t2a'])) throw new Error('stable-audio-open-1.0 is not registered')
      return entry
    },
    tool(name, args) {
      calls += 1
      return ctx.tools.execute({ callId: ToolCallId(`call-${String(calls)}`), name, arguments: args, signal: new AbortController().signal, agent: { id: 's1' } as never })
    },
    async disposePlugin() {
      const entry = [...ctx.loader.entries()].find(candidate => candidate.options.name.endsWith('/dv-fastvideo.mjs'))
      await entry?.fiber?.dispose()
    },
  }
}

/** Boot the composition with one fake server for Stable Audio Open 1.0. */
async function boot(): Promise<{ fake: FakeServer; fixture: Fixture }> {
  const fake = await startFake()
  const fixture = await start({ 'stable-audio-open-1.0': { baseUrl: fake.url, modelId: 'stable-audio' } })
  return { fake, fixture }
}

/** The value of a successful operation tool call. */
function value(result: ToolExecutionResult): OperationToolValue {
  if (result.isError) throw new Error(result.error.message)
  return result.value as OperationToolValue
}

/** The error message of a failed tool call; empty for a successful one. */
function failure(result: ToolExecutionResult): string {
  return result.isError ? result.error.message : ''
}

/** A request with the given `extra` values. */
function request(extra: Record<string, unknown>): AudioRequest {
  return { prompt: 'rain on a tin roof', seed: 3, extra }
}

describe('dv-fastvideo audio models', () => {
  it('registers one t2a entry per configured audio model with its prompt skill, and removes both on disposal', async () => {
    const { fixture } = await boot()
    expect(value(await fixture.tool('dv_models_list', { provider: 'fastvideo' }))).toEqual([{
      ...KEY, hosting: 'self-hosted', description: 'Stable Audio Open 1.0: sound effects, ambience, field recordings and instrumental music from an '
        + 'English description of the sound, in 44.1 kHz stereo. Better at sound effects and ambience than at music. It '
        + 'cannot speak or sing; use a speech model for voices. It takes a seed: the same prompt, seed and extra give the same clip.',
      prompt_skill: 'stable-audio-open-prompting',
    }])
    const skill = await fixture.ctx.skills.get('stable-audio-open-prompting')
    expect(skill?.description).toBe('Prompt rules for model stable-audio-open-1.0 for task t2a: how to describe a sound '
      + 'effect, an ambience or a music cue, and how to choose its length.')
    expect(skill?.content).toContain('Set `extra.duration_sec` to the length that the clip must fill')
    expect(fixture.ctx.tools.get('dv_audio_generate')).toBeDefined()
    await fixture.disposePlugin()
    expect(fixture.ctx.dvModels.list({ provider: 'fastvideo' })).toEqual([])
    expect(await fixture.ctx.skills.get('stable-audio-open-prompting')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_audio_generate')).toBeUndefined()
  })

  it('refuses a config that names an audio model it does not serve', async () => {
    const { fake, fixture } = await boot()
    const config = (model: string) => ({ models: {}, audioModels: { [model]: { baseUrl: fake.url, modelId: 'x' } } })
    expect(() => { FastVideo.apply(fixture.ctx, config('mmaudio-large-44k-v2')) })
      .toThrow('dv-fastvideo serves no audio model "mmaudio-large-44k-v2"; it serves: stable-audio-open-1.0.')
    expect(() => { FastVideo.apply(fixture.ctx, config('constructor')) })
      .toThrow('dv-fastvideo serves no audio model "constructor"; it serves: stable-audio-open-1.0.')
    expect(fixture.ctx.dvModels.list({ provider: 'fastvideo' })).toHaveLength(1)
  })

  it('reads the facts and gives the agent the schema after checking the served alias', async () => {
    const { fixture } = await boot()
    expect(await fixture.entry().facts()).toEqual({ modelId: 'stable-audio' })
    expect(value(await fixture.tool('dv_models_get', KEY))).toMatchObject({ schema: {
      duration_sec: { max: 47 },
      extra: {
        duration_sec: { type: 'number', description: 'Required: the clip length in seconds, above 0 and at most 47.' },
        negative_prompt: { type: 'string' }, num_inference_steps: { type: 'integer' }, guidance_scale: { type: 'number' },
      },
    } })
  })

  it('rejects the facts and the schema for a server of another alias, an error answer, or no server', async () => {
    const { fake, fixture } = await boot()
    fake.answers.info = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"served_model_name":"fasth3"}' }
    const misrouted = `The FastVideo server at ${fake.url} serves "fasth3", not stable-audio; the dv-fastvideo audioModels config `
      + 'points this model at the wrong server.'
    await expect(fixture.entry().facts()).rejects.toThrow(misrouted)
    expect(failure(await fixture.tool('dv_audio_generate', { ...KEY, reason: 'x', prompt: 'rain', extra: { duration_sec: 2 } })))
      .toBe(`Model audio/t2a/fastvideo/stable-audio-open-1.0 is unavailable: ${misrouted} Nothing was generated; no change to the call helps while the model is unavailable.`)
    fake.answers.info = errorAnswer(503, 'loading')
    await expect(fixture.entry().schema()).rejects.toThrow(`FastVideo GET /v1/model_info at ${fake.url} returned HTTP 503: loading`)
    const closed = await closedUrl()
    const offline = await start({ 'stable-audio-open-1.0': { baseUrl: closed, modelId: 'stable-audio' } })
    await expect(offline.entry().facts()).rejects.toThrow(`The FastVideo server at ${closed} cannot be reached.`)
    expect(fake.bodies).toEqual([])
  })

  it('refuses a missing length, unknown or invalid extra values, and numbers out of range before any server call', async () => {
    const { fake, fixture } = await boot()
    const problems = (extra: Record<string, unknown>) => fixture.entry().validateGenerationRequest(request(extra))
    expect(await problems({ duration_sec: 47, negative_prompt: 'vocals', num_inference_steps: 200, guidance_scale: 0 })).toEqual([])
    expect(await problems({ duration_sec: 0.5, num_inference_steps: 1, guidance_scale: 20 })).toEqual([])
    expect(await problems({})).toEqual(['Set extra.duration_sec to the clip length in seconds, above 0 and at most 47.'])
    expect(await problems({ duration_sec: 5, bpm: 120 })).toEqual(['stable-audio-open-1.0 has no extra parameter `bpm` for task t2a; '
      + 'its extra parameters: duration_sec, negative_prompt, num_inference_steps, guidance_scale.'])
    expect(await problems({ duration_sec: '5', negative_prompt: 1, num_inference_steps: 2.5, guidance_scale: 'high' })).toEqual([
      'extra."duration_sec" must be a number.', 'extra."negative_prompt" must be a string.', 'extra."num_inference_steps" must be an integer.',
      'extra."guidance_scale" must be a number.',
    ])
    expect(await problems({ duration_sec: 0 })).toEqual(['extra."duration_sec" must be above 0 and at most 47; split a longer sound into several clips.'])
    expect(await problems({ duration_sec: 47.5, num_inference_steps: 0, guidance_scale: -1 })).toEqual([
      'extra."duration_sec" must be above 0 and at most 47; split a longer sound into several clips.',
      'extra."num_inference_steps" must be from 1 to 200.', 'extra."guidance_scale" must be from 0 to 20.',
    ])
    expect(await problems({ duration_sec: 5, num_inference_steps: 201, guidance_scale: 20.5 }))
      .toEqual(['extra."num_inference_steps" must be from 1 to 200.', 'extra."guidance_scale" must be from 0 to 20.'])
    expect(failure(await fixture.tool('dv_audio_generate', { ...KEY, reason: 'x', prompt: 'rain', extra: { duration_sec: 60 } })))
      .toBe(`${CANNOT}extra."duration_sec" must be above 0 and at most 47; split a longer sound into several clips. ${REFUSAL_END}`)
    expect(fake.bodies).toEqual([])
  })

  it('renders through dv_audio_generate: the request it sends, and the clip with the duration of its WAV header', async () => {
    const { fake, fixture } = await boot()
    const result = value(await fixture.tool('dv_audio_generate', {
      ...KEY, reason: 'rain', prompt: 'rain on a tin roof, distant thunder', seed: 11,
      extra: { duration_sec: 2.5, negative_prompt: 'music', num_inference_steps: 50, guidance_scale: 7 },
    }))
    expect(fake.bodies).toEqual([{
      negative_prompt: 'music', num_inference_steps: 50, guidance_scale: 7, model: 'stable-audio', prompt: 'rain on a tin roof, distant thunder',
      seed: 11, audio_start_in_s: 0, audio_end_in_s: 2.5,
    }])
    const asset = result.outputs[0]?.asset_id as AssetId
    expect(Buffer.from(fixture.ctx.dvAssetPool.read(asset))).toEqual(wav(2.5))
    expect(fixture.ctx.dvAssetPool.get(asset)).toMatchObject({ mime: 'audio/wav', duration_sec: 2.5 })
    expect(fixture.ctx.dvProject.getRecord(fixture.project, brandString<RecordId>(result.record)).report)
      .toEqual({ seed: 11, model_id: 'stable-audio', duration_sec: 2.5 })
  })

  it('fails a render with the server error, an answer that is not a WAV clip, or the abort reason', async () => {
    const { fake, fixture } = await boot()
    const render = (signal?: AbortSignal) => fixture.entry().render(request({ duration_sec: 2 }), signal)
    fake.answers.render = errorAnswer(400, 'audio_end_in_s (2.0) must be greater than audio_start_in_s (3.0).')
    await expect(render()).rejects.toThrow(`FastVideo POST /v1/videos/sync at ${fake.url} returned HTTP 400: audio_end_in_s (2.0) must be greater than audio_start_in_s (3.0).`)
    fake.answers.render = { status: 200, headers: { 'content-type': 'video/mp4' }, body: 'MP4' }
    await expect(render()).rejects.toThrow(`FastVideo POST /v1/videos/sync at ${fake.url} answered video/mp4, not audio/wav.`)
    fake.answers.render = { status: 200, headers: {}, body: '' }
    await expect(render()).rejects.toThrow(`FastVideo POST /v1/videos/sync at ${fake.url} answered no content type, not audio/wav.`)
    fake.answers.render = { status: 200, headers: { 'content-type': 'audio/wav' }, body: 'RIFF' }
    await expect(render()).rejects.toThrow(`FastVideo POST /v1/videos/sync at ${fake.url} answered with a body that is not a WAV file.`)
    fake.answers.render = { status: 200, headers: { 'content-type': 'audio/wav' }, body: wav(0) }
    await expect(render()).rejects.toThrow(`FastVideo POST /v1/videos/sync at ${fake.url} answered with an empty WAV clip.`)
    fake.answers.render = 'hang'
    const controller = new AbortController()
    const reason = new Error('stopped by the user')
    const pending = render(controller.signal)
    setTimeout(() => { controller.abort(reason) }, 20)
    await expect(pending).rejects.toBe(reason)
  })

  it.skipIf(REAL_URL === undefined)('renders the same clip for the same seed on a running Stable Audio server', async () => {
    const fixture = await start({ 'stable-audio-open-1.0': { baseUrl: REAL_URL as string, modelId: REAL_MODEL } })
    const args = { ...KEY, reason: 'door', prompt: 'a heavy wooden door creaks open, large stone hall, reverb', seed: 5, extra: { duration_sec: 3, num_inference_steps: 30 } }
    const [first, second] = [value(await fixture.tool('dv_audio_generate', args)), value(await fixture.tool('dv_audio_generate', args))]
    const [a, b] = [first.outputs[0]?.asset_id as AssetId, second.outputs[0]?.asset_id as AssetId]
    expect(fixture.ctx.dvAssetPool.get(a)).toMatchObject({ mime: 'audio/wav', duration_sec: expect.closeTo(3, 1) as number })
    expect(Buffer.from(fixture.ctx.dvAssetPool.read(b))).toEqual(Buffer.from(fixture.ctx.dvAssetPool.read(a)))
  }, 600_000)
})
