/**
 * The Inspector component in a REAL composition: a test-only `cordis.yml` boots the DSH tool registry, the asset pool,
 * `dvProject`, `dvFfmpeg` and `dvInspector` through the Loader, with the model, the default model and the attachment
 * service as the fakes. The agent's `dv_inspect_image` and `dv_inspect_asset` calls answer as reads and write no record;
 * `dv_inspect_verify` writes a record with the verdicts and the frame picture, and `dv_inspect_improve_prompt` a record
 * with the rewritten prompt.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import DvAssetPool from '@dv/asset-pool'
import DvFfmpeg from '@dv/ffmpeg'
import DvProject, { type AssetId, type OperationToolValue, type ProjectId } from '@dv/project'
import { afterEach, describe, expect, it } from 'vitest'
import { chatProject, provideChatServices } from '../../project/tests/workspaces.ts'
import DvInspector, { recordedChecks } from '../src/index.ts'

const FFMPEG = process.env['DV_FFMPEG'] ?? '/mnt/lustre/vlm-d1su/opt/ffmpeg-native/bin/ffmpeg'
const FFPROBE = process.env['DV_FFPROBE'] ?? 'ffprobe'

/** The answer the fake model gives. */
const ANSWER = 'A red kite over a beach.'

/** A reply that the output token cap cuts off after its reasoning. */
const CUT = { cut: true } as const

/** A model that answers each request with the next queued reply, else with `reply`. */
class FakeLlm {
  readonly requests: GenerateOptions[] = []
  reply: string | Error = ANSWER
  /** Replies for the next requests, in order. */
  readonly queued: Array<string | Error | typeof CUT> = []
  /** What the route declares; undefined declares nothing. */
  modalities: string[] | undefined = ['text', 'image']

  resolveModelInfo(): Promise<{ inputModalities?: string[] }> {
    return Promise.resolve(this.modalities === undefined ? {} : { inputModalities: this.modalities })
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = this.queued.shift() ?? this.reply
    return (async function* (): AsyncGenerator<StreamChunk> {
      if (reply instanceof Error) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: reply.message, code: 'TEST' } } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'looking' } }
      if (typeof reply !== 'string') {
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
        return
      }
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'text-delta', index: 1, text: reply }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
}

/** An attachment service that accepts every image. */
class FakeAttachments {
  readonly saved: Array<{ mediaType: string; name?: string }> = []

  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
    this.saved.push(input)
    return Promise.resolve({ attachmentId: `att-${this.saved.length}`, mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 })
  }
}

/** The plugin classes the fixture rows resolve through `globalThis`, because Node imports the rows outside Vite. */
const PLUGINS = { SystemPrompt, ToolRuntime, DvProject, DvFfmpeg, DvAssetPool, DvInspector }

interface Fixture {
  ctx: Context
  dir: string
  llm: FakeLlm
  attachments: FakeAttachments
  route: { provider: string; model: string; reasoningEffort?: string }
  project: ProjectId
  /** Store bytes in the asset pool. */
  put(bytes: Uint8Array, mime: string, name: string): AssetId
  /** Run one tool as the agent of chat session `s1`, which runs in the folder of `project`. */
  call(name: string, args: Record<string, unknown>): Promise<ToolExecutionResult>
}

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

/**
 * Boot the composition from a test-only `cordis.yml`.
 * @param options - whether the model services are mounted, the inspector's `imageInput`, and its other config lines.
 * @returns the fixture, with a project whose folder chat session `s1` runs in.
 */
async function start(options: { models?: boolean; imageInput?: boolean; inspector?: string[] } = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'dv-inspector-'))
  const globals = globalThis as typeof globalThis & { __dvInspectorComposition?: typeof PLUGINS }
  globals.__dvInspectorComposition = PLUGINS
  const rows: string[] = []
  const row = (id: string, key: keyof typeof PLUGINS, config: string[]): void => {
    writeFileSync(join(dir, `${id}.mjs`), `export default globalThis.__dvInspectorComposition.${key}\n`)
    rows.push(`- id: ${id}`, `  name: ${pathToFileURL(join(dir, `${id}.mjs`)).href}`, ...config.length === 0 ? [] : ['  config:', ...config.map(line => `    ${line}`)])
  }
  row('system-prompt', 'SystemPrompt', [])
  row('tools', 'ToolRuntime', [])
  row('dv-project', 'DvProject', [`projectsFolder: ${join(dir, 'projects')}`])
  row('dv-ffmpeg', 'DvFfmpeg', [`ffmpegPath: ${FFMPEG}`, `ffprobePath: ${FFPROBE}`])
  row('dv-asset-pool', 'DvAssetPool', [])
  row('dv-inspector', 'DvInspector', [...options.imageInput === false ? ['imageInput: false'] : [], ...options.inspector ?? []])
  writeFileSync(join(dir, 'cordis.yml'), `${rows.join('\n')}\n`)

  const ctx = new Context()
  const services = provideChatServices(ctx)
  const llm = new FakeLlm()
  const attachments = new FakeAttachments()
  const route: Fixture['route'] = { provider: 'test-provider', model: 'test-vision' }
  if (options.models !== false) {
    ctx.provide('llm', llm)
    ctx.provide('agentDefaultModel', { currentSelection: () => route })
    ctx.provide('attachments', attachments)
  }
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(dir, 'cordis.yml')).href } })
  await ctx.loader.await()
  disposers.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const origin = { actor: 'user' as const, surface: 'api' as const, session: null, turn: null, tool_call: null, intent: 'create' }
  const project = await chatProject(ctx.dvProject, services, 'inspect', origin)
  let calls = 0
  return {
    ctx, dir, llm, attachments, route, project,
    put: (bytes, mime, name) => ctx.dvAssetPool.importAsset(project, bytes, { mime, name }, null),
    call(name, args) {
      calls += 1
      return ctx.tools.execute({ callId: ToolCallId(`call-${calls}`), name, arguments: args, signal: new AbortController().signal, agent: { id: 's1' } as never })
    },
  }
}

/** The value of a successful operation tool call. */
function value(result: ToolExecutionResult): OperationToolValue {
  if (result.isError) throw new Error(result.error.message)
  return result.value as OperationToolValue
}

/** The error message of a failed tool call. */
function failure(result: ToolExecutionResult): string {
  return result.isError ? result.error.message : ''
}

/** One red 1×1 PNG. */
const RED_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

describe('dvInspector', () => {
  it('registers the operations with their dv_inspect_* tools and removes them on disposal', async () => {
    const fixture = await start()
    const specs = fixture.ctx.dvProject.listOperations().filter(spec => spec.component === 'inspect')
    expect(specs.map(spec => [spec.name, spec.readOnly])).toEqual([
      ['inspect.asset', true], ['inspect.image', true], ['inspect.verify', undefined], ['inspect.improve_prompt', undefined],
    ])
    expect(fixture.ctx.tools.get('dv_inspect_verify')).toBeDefined()
    expect(fixture.ctx.tools.get('dv_inspect_asset')).toBeDefined()
    expect(fixture.ctx.tools.schemas().find(tool => tool.name === 'dv_inspect_image')?.description).toContain('A read that writes no record.')
    const entry = [...fixture.ctx.loader.entries()].find(candidate => candidate.options.name.endsWith('/dv-inspector.mjs'))
    await entry?.fiber?.dispose()
    expect(fixture.ctx.dvProject.listOperations().filter(spec => spec.component === 'inspect')).toEqual([])
    expect(fixture.ctx.tools.get('dv_inspect_image')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_inspect_verify')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_inspect_improve_prompt')).toBeUndefined()
  })

  it('shows an image to the default model and answers as a read', async () => {
    const fixture = await start()
    const image = fixture.put(RED_PNG, 'image/png', 'kite.png')
    const before = fixture.ctx.dvProject.listHistory({ project: fixture.project }).length
    const look = value(await fixture.call('dv_inspect_image', { reason: 'look at the kite', question: 'What color is the kite?', inputs: { image } }))
    expect(look).toMatchObject({ record: '', status: 'done', outputs: [], report: { question: 'What color is the kite?', answer: ANSWER, model: 'test-vision' } })
    expect(fixture.ctx.dvProject.listHistory({ project: fixture.project })).toHaveLength(before)
    expect(fixture.attachments.saved).toMatchObject([{ mediaType: 'image/png', name: 'kite.png' }])
    expect(fixture.llm.requests[0]).toMatchObject({ provider: 'test-provider', model: 'test-vision', maxTokens: 1024 })
    expect(fixture.llm.requests[0]?.messages[0]?.content).toMatchObject([{ type: 'image', attachment: { attachmentId: 'att-1' } }, { type: 'text', text: 'What color is the kite?' }])
    expect(fixture.llm.requests[0]).not.toHaveProperty('reasoningEffort')
    fixture.route.reasoningEffort = 'low'
    const defaulted = value(await fixture.call('dv_inspect_image', { reason: 'look again', inputs: { image } }))
    expect(String((defaulted.report as Record<string, unknown>)['question'])).toContain('Describe this image')
    expect(fixture.llm.requests[1]).toMatchObject({ reasoningEffort: 'low' })
    const spec = fixture.ctx.dvProject.listOperations().find(entry => entry.name === 'inspect.image')
    const record = fixture.ctx.dvProject.getState(fixture.project).components.proj.records[0]
    expect(record === undefined ? '' : spec?.summarize({ ...record, report: { answer: ANSWER } })).toBe(`inspected: ${ANSWER}`)
    expect(record === undefined ? '' : spec?.summarize({ ...record, report: { unsupported: 'no' } })).toBe('inspected: images unsupported')
  })

  it('explains why it cannot look, and fails for other media types, missing inputs and model errors', async () => {
    const fixture = await start()
    const image = fixture.put(RED_PNG, 'image/png', 'kite.png')
    const text = fixture.put(Buffer.from('notes'), 'text/plain', 'notes.txt')
    expect(failure(await fixture.call('dv_inspect_image', { reason: 'no image' }))).toContain('needs input "image"')
    expect(failure(await fixture.call('dv_inspect_image', { reason: 'text', inputs: { image: text } })))
      .toContain('needs a PNG, JPEG, WebP, or GIF image; the input is text/plain')
    fixture.llm.modalities = ['text']
    const textOnly = value(await fixture.call('dv_inspect_image', { reason: 'text model', inputs: { image } }))
    expect(textOnly.report).toMatchObject({ answer: null, unsupported: expect.stringContaining('does not accept image input') as string })
    fixture.llm.modalities = undefined
    expect(value(await fixture.call('dv_inspect_image', { reason: 'unknown model', inputs: { image } })).report)
      .toMatchObject({ unsupported: expect.stringContaining('does not accept image input') as string })
    expect(fixture.attachments.saved).toHaveLength(0)
    fixture.llm.modalities = ['image']
    fixture.llm.reply = new Error('quota')
    expect(failure(await fixture.call('dv_inspect_image', { reason: 'quota', inputs: { image } }))).toBe('The model call failed: quota')
  })

  it('reports images as unsupported when the deployment switches image input off', async () => {
    const fixture = await start({ imageInput: false })
    const image = fixture.put(RED_PNG, 'image/png', 'kite.png')
    const off = value(await fixture.call('dv_inspect_image', { reason: 'look', question: 'what?', inputs: { image } }))
    expect(off.report).toMatchObject({ question: 'what?', answer: null, unsupported: expect.stringContaining('text-only') as string })
    expect(fixture.llm.requests).toHaveLength(0)
  })

  it('has no inspect.image without the model services', async () => {
    const fixture = await start({ models: false })
    expect(fixture.ctx.dvProject.listOperations().map(spec => spec.name)).toContain('inspect.asset')
    expect(fixture.ctx.tools.get('dv_inspect_image')).toBeUndefined()
    expect(fixture.ctx.tools.get('dv_inspect_verify')).toBeUndefined()
    await expect(fixture.ctx.dvInspector.verifyClip('clip' as AssetId, 'a kite', null, fixture.dir))
      .rejects.toThrow('needs the llm, agentDefaultModel and attachments services')
    const state = fixture.ctx.dvProject.getState(fixture.project)
    const anyRecord = state.components.proj.records[0]
    if (anyRecord === undefined) throw new Error('no record')
    await expect(fixture.ctx.dvInspector.improvePrompt(anyRecord, state)).rejects.toThrow('inspect.improve_prompt needs the llm')
    await expect(fixture.ctx.dvInspector.inspectImage(fixture.put(RED_PNG, 'image/png', 'kite.png'), 'q'))
      .rejects.toThrow('needs the llm, agentDefaultModel and attachments services')
  })

  it.skipIf(!existsSync(FFMPEG))('reads an asset\'s metadata with ffprobe as a read', async () => {
    const fixture = await start()
    const clipPath = join(fixture.dir, 'clip.mp4')
    await fixture.ctx.dvFfmpeg.run({
      argv: ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=10', '-pix_fmt', 'yuv420p', '{{out:clip.mp4}}'],
      inputs: [], outputs: ['clip.mp4'], dir: fixture.dir,
    })
    const clip = fixture.ctx.dvAssetPool.importAsset(fixture.project, { path: clipPath }, { mime: 'video/mp4', name: 'clip.mp4' }, null)
    const before = fixture.ctx.dvProject.listHistory({ project: fixture.project }).length
    const read = value(await fixture.call('dv_inspect_asset', { reason: 'how long is it', inputs: { asset: clip } }))
    expect(read).toMatchObject({ record: '', outputs: [], report: { width: 160, height: 90, has_audio: false, codec: 'h264', video_duration_sec: expect.any(Number) as number } })
    expect((read.report as { duration_sec: number }).duration_sec).toBeCloseTo(1, 0)
    expect(fixture.ctx.dvProject.listHistory({ project: fixture.project })).toHaveLength(before)
    const text = fixture.put(Buffer.from('notes'), 'text/plain', 'notes.txt')
    expect(failure(await fixture.call('dv_inspect_asset', { reason: 'not media', inputs: { asset: text } }))).toContain('ffprobe exited with')
    const spec = fixture.ctx.dvProject.listOperations().find(entry => entry.name === 'inspect.asset')
    const record = fixture.ctx.dvProject.getState(fixture.project).components.proj.records[0]
    expect(record === undefined ? '' : spec?.summarize({ ...record, inputs: [{ role: 'asset', ref: { asset: clip }, resolved_asset: clip }] }))
      .toBe(`inspected ${clip.slice(0, 8)}`)
    expect(record === undefined ? '' : spec?.summarize(record)).toBe('inspected asset')
  })

  describe.skipIf(!existsSync(FFMPEG))('inspect.verify', () => {
    const SPLIT = '```json\n{"visual": ["Is there a red kite?", "Is anyone holding the kite?", "Is the sky blue?"], "audio": ["Is there wind?"]}\n```'
    const REVIEW = JSON.stringify({
      visual: ['Is there a red kite?', 'Is the sky blue?'], audio: ['Is there wind?'],
      changes: [{ kind: 'removed', check: 'Is anyone holding the kite?', reason: 'The prompt asks for no person.' }],
    })
    /**
     * A review answer that keeps the checks.
     * @param visual - the visual checks.
     * @returns the answer.
     */
    const unchanged = (...visual: string[]): string => JSON.stringify({ visual, audio: [], changes: [] })
    const VERDICTS = 'Here: {"verdicts": [{"verdict": "met", "evidence": "Frames 1-8 show red."}, {"verdict": "not_met", "evidence": "No sky in any frame."}]}'

    /**
     * A project with a `clip.render` operation that makes a two-second red video from a prompt, and one render of it.
     * @param report - the render's report.
     * @param prompt - the render's prompt.
     * @param inspector - config lines of the inspector.
     * @returns the fixture, the render record and its video.
     */
    async function rendered(
      report: Record<string, unknown> = {}, prompt = 'A red kite in a blue sky.', inspector: string[] = [],
    ): Promise<{ fixture: Fixture; render: string; video: AssetId }> {
      const fixture = await start({ inspector })
      fixture.ctx.dvProject.registerComponent('clip')
      fixture.ctx.dvProject.registerOperation({
        name: 'clip.render', component: 'clip', version: '1', description: 'Render a test clip.',
        params: { prompt: { type: 'string', required: true, description: 'The prompt.' } }, inputs: {},
        outputs: [{ role: 'video', type: 'video' }], deterministic: false, resource: 'none', summarize: () => 'rendered',
        execute: async (context) => {
          await fixture.ctx.dvFfmpeg.run({
            argv: ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=2:r=10', '-pix_fmt', 'yuv420p', '{{out:clip.mp4}}'],
            inputs: [], outputs: ['clip.mp4'], dir: context.scratchDir,
          })
          return { outputs: [context.importAsset({ path: join(context.scratchDir, 'clip.mp4') }, { mime: 'video/mp4', name: 'clip.mp4' })], report }
        },
      })
      const origin = { actor: 'user' as const, surface: 'canvas' as const, session: null, turn: null, tool_call: null, intent: 'render' }
      const result = await fixture.ctx.dvProject.run({ project: fixture.project, operation: 'clip.render', params: { prompt }, inputs: [], ...origin })
      const video = result.outputs[0]
      if (result.record === null || video === undefined) throw new Error('the test render wrote no video')
      return { fixture, render: result.record.id, video }
    }

    it('lays out the frame picture with the configured frames per row', async () => {
      const { fixture, video } = await rendered({}, 'A red kite in a blue sky.', ['verifyFramesPerRow: 8'])
      fixture.llm.queued.push(SPLIT, REVIEW, VERDICTS)
      const verified = value(await fixture.call('dv_inspect_verify', { reason: 'does it match', inputs: { video } }))
      const frames = verified.outputs[0]?.asset_id as AssetId
      expect(await fixture.ctx.dvInspector.inspectAsset(frames)).toMatchObject({ width: 5376, height: 378 })
    })

    it('checks a clip against the prompt of the render that made it and records the verdicts and the frame picture', async () => {
      const { fixture, render, video } = await rendered({ expanded_prompt: 'A red kite (kite.png) in a blue sky.' })
      fixture.llm.queued.push(SPLIT, REVIEW, VERDICTS)
      const before = fixture.ctx.dvProject.listHistory({ project: fixture.project }).length
      const verified = value(await fixture.call('dv_inspect_verify', { reason: 'does it match', inputs: { video } }))
      expect(verified).toMatchObject({
        status: 'done',
        report: {
          model: 'test-vision', prompt_record: render, prompt: 'A red kite (kite.png) in a blue sky.', checks_from: null,
          frames: { count: 8, at_sec: [0.125, 0.375, 0.625, 0.875, 1.125, 1.375, 1.625, 1.875] },
          split: { visual: ['Is there a red kite?', 'Is anyone holding the kite?', 'Is the sky blue?'], audio: ['Is there wind?'] },
          review_changes: [{ kind: 'removed', check: 'Is anyone holding the kite?', into: [], reason: 'The prompt asks for no person.' }],
          checks: [
            { check: 'Is there a red kite?', verdict: 'met', evidence: 'Frames 1-8 show red.' },
            { check: 'Is the sky blue?', verdict: 'not_met', evidence: 'No sky in any frame.' },
          ],
          audio_checks: ['Is there wind?'], met: 1, not_met: 1, unsure: 0,
        },
      })
      expect(fixture.ctx.dvProject.listHistory({ project: fixture.project })).toHaveLength(before + 1)
      expect(verified.outputs).toMatchObject([{ role: 'frames', mime: 'image/jpeg' }])
      const frames = verified.outputs[0]?.asset_id ?? ''
      expect(fixture.ctx.dvAssetPool.get(frames as AssetId)).toMatchObject({ mime: 'image/jpeg', name: 'frames.jpg' })
      expect(await fixture.ctx.dvInspector.inspectAsset(frames as AssetId)).toMatchObject({ width: 2688, height: 756 })
      const [split, review, judge] = fixture.llm.requests
      expect(split).toMatchObject({ provider: 'test-provider', model: 'test-vision', maxTokens: 32768 })
      expect(split?.messages[0]?.content).toEqual([{ type: 'text', text: expect.stringContaining('Prompt:\nA red kite (kite.png) in a blue sky.') as string }])
      // The review sees the prompt and the split checks, and no picture.
      expect(review).toMatchObject({ maxTokens: 32768 })
      expect(review?.messages[0]?.content).toEqual([{
        type: 'text',
        text: expect.stringContaining('Prompt:\nA red kite (kite.png) in a blue sky.\n\nVisual checks:\n1. Is there a red kite?\n2. Is anyone holding the kite?\n3. Is the sky blue?\n\nSound checks:\n1. Is there wind?') as string,
      }])
      expect(judge?.messages[0]?.content).toMatchObject([
        { type: 'image', attachment: { mediaType: 'image/jpeg' } },
        { type: 'text', text: expect.stringContaining('The frames are at 0.1, 0.4, 0.6, 0.9, 1.1, 1.4, 1.6, 1.9 seconds.') as string },
      ])
      expect((judge?.messages[0]?.content[1] as { text: string }).text).toContain('Checks:\n1. Is there a red kite?\n2. Is the sky blue?')
      // The check shows the picture to the model, and the agent's tool result shows the output picture again.
      expect(fixture.attachments.saved).toMatchObject([{ mediaType: 'image/jpeg', name: 'frames.jpg' }, { mediaType: 'image/jpeg', name: 'frames.jpg' }])
      const spec = fixture.ctx.dvProject.listOperations().find(entry => entry.name === 'inspect.verify')
      const record = fixture.ctx.dvProject.getState(fixture.project).components.proj.records.at(-1)
      if (record === undefined) throw new Error('no record')
      expect(spec?.summarize(record)).toBe('verified: 1 met, 1 not met, 0 unsure')
      const { report: _report, ...unreported } = record
      expect(spec?.summarize(unreported)).toBe('verified')
    })

    it('reuses the reviewed checks of the newest verification of the same prompt unless the call asks for fresh checks', async () => {
      const { fixture, video } = await rendered()
      fixture.llm.queued.push(SPLIT, REVIEW, VERDICTS)
      const first = value(await fixture.call('dv_inspect_verify', { reason: 'check', inputs: { video } }))
      const made = {
        split: { visual: ['Is there a red kite?', 'Is anyone holding the kite?', 'Is the sky blue?'], audio: ['Is there wind?'] },
        review_changes: [{ kind: 'removed', check: 'Is anyone holding the kite?', into: [], reason: 'The prompt asks for no person.' }],
        audio_checks: ['Is there wind?'],
      }
      fixture.llm.queued.push(VERDICTS)
      const again = value(await fixture.call('dv_inspect_verify', { reason: 'again', inputs: { video } }))
      // Only the verdicts are asked again, for the same checks.
      expect(fixture.llm.requests).toHaveLength(4)
      expect((fixture.llm.requests[3]?.messages[0]?.content[1] as { text: string }).text).toContain('Checks:\n1. Is there a red kite?\n2. Is the sky blue?')
      expect(again.report).toMatchObject({ checks_from: first.record, ...made, met: 1, not_met: 1 })
      fixture.llm.queued.push(VERDICTS)
      expect(value(await fixture.call('dv_inspect_verify', { reason: 'third', inputs: { video } })).report).toMatchObject({ checks_from: first.record })
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', unchanged('Is it red?'), '{"verdicts": [{"verdict": "met"}]}')
      const fresh = value(await fixture.call('dv_inspect_verify', { reason: 'fresh', fresh_checks: true, inputs: { video } }))
      expect(fresh.report).toMatchObject({ checks_from: null, split: { visual: ['Is it red?'], audio: [] }, review_changes: [], checks: [{ check: 'Is it red?' }] })
      expect(fixture.llm.requests).toHaveLength(8)
      fixture.llm.queued.push('{"verdicts": [{"verdict": "not_met"}]}')
      expect(value(await fixture.call('dv_inspect_verify', { reason: 'after fresh', inputs: { video } })).report)
        .toMatchObject({ checks_from: fresh.record, checks: [{ check: 'Is it red?', verdict: 'not_met' }] })
      // Another prompt makes its own checks.
      fixture.llm.queued.push('{"visual": []}', '{"visual": []}')
      expect(value(await fixture.call('dv_inspect_verify', { reason: 'other', prompt: 'A red square.', inputs: { video } })).report).toMatchObject({ checks_from: null })
      // A recorded report without the reviewed fields offers nothing to reuse, and an older one still does.
      const records = fixture.ctx.dvProject.getState(fixture.project).components.proj.records
      const newest = records.find(record => record.id === fresh.record)
      if (newest === undefined) throw new Error('no record')
      expect(recordedChecks([...records, { ...newest, report: { prompt: 'A red kite in a blue sky.', checks: [] } }], 'A red kite in a blue sky.'))
        .toMatchObject({ from: fresh.record, checks: { visual: ['Is it red?'], audio: [] } })
      expect(recordedChecks(records, 'A green kite.')).toBeNull()
    })

    it('takes the prompt parameter of a render without an expanded prompt, or the prompt the call passes', async () => {
      const { fixture, render, video } = await rendered()
      fixture.llm.queued.push('{"visual": [], "audio": []}', '{"visual": []}')
      expect(value(await fixture.call('dv_inspect_verify', { reason: 'check', inputs: { video } })).report)
        .toMatchObject({
          prompt_record: render, split: { visual: [], audio: [] }, review_changes: [], checks: [], audio_checks: [],
          met: 0, not_met: 0, unsure: 0,
        })
      // No visual check after the review leaves nothing to show the picture for.
      expect(fixture.llm.requests).toHaveLength(2)
      expect(fixture.llm.requests[0]?.messages[0]?.content).toEqual([{ type: 'text', text: expect.stringContaining('Prompt:\nA red kite in a blue sky.') as string }])
      expect((fixture.llm.requests[1]?.messages[0]?.content[0] as { text: string }).text).toContain('Visual checks:\n(none)\n\nSound checks:\n(none)')
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', unchanged('Is it red?'), '{"verdicts": [{"verdict": "unsure"}]}')
      expect(value(await fixture.call('dv_inspect_verify', { reason: 'check', prompt: 'A red square.', inputs: { video } })).report)
        .toMatchObject({ prompt_record: null, checks: [{ check: 'Is it red?', verdict: 'unsure', evidence: '' }], audio_checks: [], unsure: 1 })
      expect(fixture.llm.requests[2]?.messages[0]?.content).toEqual([{ type: 'text', text: expect.stringContaining('Prompt:\nA red square.') as string }])
    })

    it('fails for a clip without a prompt, a model that takes no images, and answers that are not the expected JSON', async () => {
      const { fixture, video } = await rendered()
      const imported = fixture.put(Buffer.from('an imported video'), 'video/mp4', 'imported.mp4')
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'no prompt', inputs: { video: imported } })))
        .toContain('was not made from a prompt; pass the prompt to check it against')
      fixture.llm.queued.push('I cannot do that.')
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'prose', inputs: { video } })))
        .toContain('The model did not answer the split into checks with the expected JSON')
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', '{"visual": ["Is it red?"], "changes": [{"kind": "merged", "check": "Is it red?"}]}')
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'bad review', inputs: { video } })))
        .toContain('The model did not answer the review of the checks with the expected JSON')
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', CUT)
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'cut off', inputs: { video } })))
        .toContain('The model reached its output limit of 32768 tokens, reasoning included, before it finished the review of the checks; raise verifyMaxTokens.')
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', unchanged('Is it red?', 'Is it a kite?'), '{"verdicts": [{"verdict": "met"}]}')
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'short', inputs: { video } }))).toContain('The model gave 1 verdicts for 2 checks.')
      fixture.llm.queued.push('{"visual": ["Is it red?"]}', unchanged('Is it red?'), '{"verdicts": [{"verdict": "maybe"}]}')
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'bad verdict', inputs: { video } })))
        .toContain('The model did not answer the verdicts with the expected JSON')
      fixture.llm.queued.push(new Error('quota'))
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'quota', inputs: { video } }))).toContain('The model call failed: quota')
      fixture.llm.modalities = ['text']
      expect(failure(await fixture.call('dv_inspect_verify', { reason: 'text model', inputs: { video } }))).toContain('does not accept image input')
    })

    it('rewrites the prompt of a verified clip for the checks it missed, keeping its references', async () => {
      const prompt = 'A red @[kite](dv:asset/k1) in a blue sky.'
      const { fixture, render, video } = await rendered({}, prompt)
      fixture.llm.queued.push(SPLIT, REVIEW, VERDICTS)
      const verified = value(await fixture.call('dv_inspect_verify', { reason: 'check', inputs: { video } }))
      const rewrite = { prompt: 'A blue sky fills the top half. A red @[kite](dv:asset/k1) flies in it.', changes: ['Put the blue sky first.'] }
      fixture.llm.queued.push(JSON.stringify(rewrite))
      const before = fixture.ctx.dvProject.listHistory({ project: fixture.project }).length
      const improved = value(await fixture.call('dv_inspect_improve_prompt', { reason: 'fix the sky', verification: verified.record }))
      expect(improved).toMatchObject({ status: 'done', outputs: [], report: { model: 'test-vision', verification: verified.record, ...rewrite } })
      expect(fixture.ctx.dvProject.listHistory({ project: fixture.project })).toHaveLength(before + 1)
      const asked = (fixture.llm.requests[3]?.messages[0]?.content[0] as { text: string }).text
      expect(asked).toContain('1. Is the sky blue? (not met: No sky in any frame.)')
      expect(asked).not.toContain('Is there a red kite?')
      expect(asked).toContain(`Prompt:\n${prompt}`)
      const spec = fixture.ctx.dvProject.listOperations().find(entry => entry.name === 'inspect.improve_prompt')
      const record = fixture.ctx.dvProject.getState(fixture.project).components.proj.records.at(-1)
      if (record === undefined) throw new Error('no record')
      expect(spec?.summarize(record)).toBe('improved prompt: 1 changes')
      expect(spec?.summarize({ ...record, report: {} })).toBe('improved prompt: 0 changes')
      const { report: _report, ...unreported } = record
      expect(spec?.summarize(unreported)).toBe('improved prompt')
      fixture.llm.queued.push(JSON.stringify({ prompt: 'A red @[kite](dv:asset/k1) and @[bird](dv:asset/b2).' }))
      expect(failure(await fixture.call('dv_inspect_improve_prompt', { reason: 'adds', verification: verified.record })))
        .toContain('The rewritten prompt adds references that the prompt does not have: @[bird](dv:asset/b2)')
      fixture.llm.queued.push('{"changes": []}')
      expect(failure(await fixture.call('dv_inspect_improve_prompt', { reason: 'no prompt', verification: verified.record })))
        .toContain('The model did not answer the rewrite with the expected JSON')
      expect(failure(await fixture.call('dv_inspect_improve_prompt', { reason: 'unknown', verification: 'nope' }))).toContain('Record nope is not in the project.')
      expect(failure(await fixture.call('dv_inspect_improve_prompt', { reason: 'render', verification: render })))
        .toContain(`Record ${render} is not a finished inspect.verify record.`)
      const state = fixture.ctx.dvProject.getState(fixture.project)
      const done = state.components.proj.records.find(candidate => candidate.id === verified.record)
      if (done === undefined) throw new Error('no verification')
      await expect(fixture.ctx.dvInspector.improvePrompt({ ...done, report: { ...done.report, prompt_record: 'gone' } }, state))
        .rejects.toThrow('is not in the project')
      await expect(fixture.ctx.dvInspector.improvePrompt({ ...done, report: { checks: [{ check: 'Is it red?', verdict: 'met' }] } }, state))
        .rejects.toThrow('found every check met; there is nothing to improve')
      const { report: _doneReport, ...unreportedDone } = done
      await expect(fixture.ctx.dvInspector.improvePrompt(unreportedDone, state)).rejects.toThrow('found every check met')
    })

    it('rewrites the prompt that the verification call passed', async () => {
      const { fixture, video } = await rendered()
      fixture.llm.queued.push('{"visual": ["Is it a square?"]}', unchanged('Is it a square?'), '{"verdicts": [{"verdict": "unsure", "evidence": "Too small."}]}')
      const verified = value(await fixture.call('dv_inspect_verify', { reason: 'check', prompt: 'A red square.', inputs: { video } }))
      fixture.llm.queued.push('{"prompt": "A large red square fills the frame."}')
      expect(value(await fixture.call('dv_inspect_improve_prompt', { reason: 'fix', verification: verified.record })).report)
        .toMatchObject({ prompt: 'A large red square fills the frame.', changes: [] })
      const asked = (fixture.llm.requests[3]?.messages[0]?.content[0] as { text: string }).text
      expect(asked).toContain('1. Is it a square? (could not be confirmed: Too small.)')
      expect(asked).toContain('Prompt:\nA red square.')
    })

    it('fails when the deployment switches image input off', async () => {
      const fixture = await start({ imageInput: false })
      await expect(fixture.ctx.dvInspector.verifyClip('clip' as AssetId, 'a kite', null, fixture.dir)).rejects.toThrow('configured as text-only')
      expect(fixture.llm.requests).toHaveLength(0)
    })

    it('fails for a file without a video duration', async () => {
      const fixture = await start()
      const image = fixture.put(RED_PNG, 'image/png', 'kite.png')
      await expect(fixture.ctx.dvInspector.verifyClip(image, 'a kite', null, fixture.dir)).rejects.toThrow(`Asset ${image} has no video duration`)
    })
  })
})
