/**
 * The Inspector component of DreamVerse as the `dvInspector` Cordis service: analysis of assets. It owns four
 * operations:
 * - `inspect.image`: the harness's default model answers a question about an image asset. The image reaches the model
 *   through the attachment service, as every model-visible image does. A read that writes no record. Registered while
 *   `llm`, `agentDefaultModel` and `attachments` are mounted.
 * - `inspect.asset`: ffprobe reads an asset's duration, frame size, codec and audio presence through `dvFfmpeg`. A read
 *   that writes no record.
 * - `inspect.verify`: checks a video clip against the prompt it was rendered from. ffmpeg tiles evenly spaced frames of
 *   the clip into one picture; the default model splits the prompt into yes/no checks without the picture, reviews the
 *   checks against the prompt in a second request that sees only the prompt and the checks, then answers each reviewed
 *   visual check from the picture. A later verification of the same prompt text reuses the reviewed checks of the
 *   newest earlier one unless the call asks for fresh checks, so that clips of one prompt are judged by the same checks.
 *   It writes a record whose report holds the verdicts and whose output is the frame picture, so a view can show the
 *   result again. Registered with `inspect.image`.
 * - `inspect.improve_prompt`: the default model rewrites the prompt of a verified clip so that a new render is more
 *   likely to meet the checks the verification found not met or could not confirm. It writes a record whose report
 *   holds the new prompt; nothing is rendered. Registered with `inspect.image`.
 *
 * `dvProject` turns each operation into its agent tool (`dv_inspect_image`, `dv_inspect_asset`, `dv_inspect_verify`,
 * `dv_inspect_improve_prompt`).
 * The component reads assets from the asset pool and has no reducer: its operations change no project state.
 *
 * @module @dv/inspector
 */
import { readFile } from 'node:fs/promises'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { BlockAssembler, type RequestUserInput } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import type {} from '@dv/asset-pool'
import type {} from '@dv/ffmpeg'
import type { AssetId, OperationContext, OperationResult, OperationSpec, ProjectRecord, ProjectState } from '@dv/project'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Inspector component: read-only analysis of images and other assets. */
    dvInspector: DvInspector
  }
}

/** `dvInspector` plugin configuration. */
export interface Config {
  /** The output token cap of one `inspect.image` answer. */
  maxTokens: number
  /**
   * Whether the agent model accepts images; false makes `inspect.image` report that instead of calling the model, and
   * makes `inspect.verify` fail.
   */
  imageInput: boolean
  /** How many evenly spaced frames of a clip `inspect.verify` shows the model. */
  verifyFrames: number
  /** The width in pixels of each frame in the `inspect.verify` picture; the height keeps the clip's aspect ratio. */
  verifyFrameWidth: number
  /** How many frames one row of the `inspect.verify` picture holds; fewer frames than that fill one row. */
  verifyFramesPerRow: number
  /** The output token cap of each of the three model answers of `inspect.verify`, reasoning included. */
  verifyMaxTokens: number
}

/** Loader validation. */
export const Config: z<Config> = z.object({
  maxTokens: z.number().default(1024),
  imageInput: z.boolean().default(true),
  verifyFrames: z.natural().min(1).default(8),
  verifyFrameWidth: z.natural().min(16).default(672),
  verifyFramesPerRow: z.natural().min(1).default(4),
  verifyMaxTokens: z.natural().min(1).default(32768),
})

/** The raster formats the attachment service accepts, by asset media type. */
const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set<ImageMediaType>(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** The question `inspect.image` asks when the call names none. */
const DEFAULT_QUESTION = 'Describe this image: the subject, the framing, the lighting, and anything that looks wrong.'

/** The file name of the `inspect.verify` picture. */
const FRAMES_FILE = 'frames.jpg'

/** What a model answer of `inspect.verify` says about one check. */
const VERDICTS = ['met', 'not_met', 'unsure'] as const

/** One verdict of `inspect.verify`. */
type Verdict = typeof VERDICTS[number]

/** The checks the model splits a prompt into. */
const SplitAnswer: z<{ visual: string[]; audio: string[] }> = z.object({
  visual: z.array(z.string()).required(),
  audio: z.array(z.string()).default([]),
})

/** What the review of the checks did to one check. */
const REVIEW_KINDS = ['removed', 'rewritten', 'split', 'moved_to_audio', 'added'] as const

/** One change the review made: the check as it was (or the added check), the checks that replace it, and why. */
type ReviewChange = { kind: typeof REVIEW_KINDS[number]; check: string; into: string[]; reason: string }

/** The changes that the review made. */
const ReviewChanges: z<ReviewChange[]> = z.array(z.object({
  kind: z.union(REVIEW_KINDS).required(),
  check: z.string().required(),
  into: z.array(z.string()).default([]),
  reason: z.string().default(''),
}))

/** The reviewed checks and the changes that the review made. */
const ReviewAnswer: z<{ visual: string[]; audio: string[]; changes: ReviewChange[] }> = z.object({
  visual: z.array(z.string()).required(),
  audio: z.array(z.string()).default([]),
  changes: ReviewChanges.default([]),
})

/** The model's verdicts, one per visual check in check order. */
const JudgeAnswer: z<{ verdicts: Array<{ verdict: Verdict; evidence: string }> }> = z.object({
  verdicts: z.array(z.object({
    verdict: z.union(VERDICTS).required(),
    evidence: z.string().default(''),
  })).required(),
})

/** What `inspect.verify` reports, in the snake_case of tool results. */
type VerifyReport = {
  model: string
  /** The record whose prompt the clip was checked against; null when the call passed its own prompt. */
  prompt_record: string | null
  /** The prompt text the clip was checked against. */
  prompt: string
  /** The verification that split and reviewed the checks, when this one reused them; null when it made its own. */
  checks_from: string | null
  frames: { count: number; at_sec: number[] }
  /** The checks as the model first split the prompt, before the review; those of `checks_from` when reused. */
  split: { visual: string[]; audio: string[] }
  /** What the review changed, empty when every check passed it; that of `checks_from` when reused. */
  review_changes: ReviewChange[]
  /** The reviewed visual checks with their verdicts. */
  checks: Array<{ check: string; verdict: Verdict; evidence: string }>
  /** Checks that need the clip's sound, which the frames cannot answer. */
  audio_checks: string[]
  met: number
  not_met: number
  unsure: number
}

/** The instruction that splits a prompt into checks; the prompt follows it. */
const SPLIT_INSTRUCTION = `Below is the prompt of one generated video clip. Split it into short, independent yes/no checks of what the clip must show.
Rules:
- One fact per check, phrased as a question a viewer can answer yes or no, such as "Is the girl seen only from behind?".
- Phrase every check so that "yes" means the clip does what the prompt asks. For something the prompt forbids, ask whether it is absent, such as "Is the clip free of on-screen text?", not "Is there on-screen text?".
- Cover the subjects, their look, their position in the frame, their actions, the setting, the lighting and colors, the art style, and the camera framing and movement.
- Put checks that need sound (ambience, music, voices) in "audio", not in "visual".
- Skip notes about the prompt itself, such as retention analysis.
Answer with JSON only: {"visual": ["..."], "audio": ["..."]}

Prompt:
`

/**
 * The instruction that reviews the split checks against the prompt.
 * @param prompt - the prompt the checks come from.
 * @param split - the checks as first split.
 * @returns the instruction.
 */
function reviewInstruction(prompt: string, split: { visual: readonly string[]; audio: readonly string[] }): string {
  const list = (checks: readonly string[]): string => (checks.length === 0 ? '(none)' : checks.map((check, index) => `${index + 1}. ${check}`).join('\n'))
  return `Below are the prompt of one generated video clip and the yes/no checks it was split into. The visual checks will be answered from still frames taken evenly from the clip; the sound checks are listed and not answered. Review the checks against the prompt and fix them.
For each check:
- Does the prompt ask for it or clearly imply it? Remove a check that the prompt does not ask for.
- Does "yes" mean the clip does what the prompt asks? Rewrite a check whose "yes" would mean the clip breaks the prompt; for a prompt that forbids on-screen text, ask "Is the clip free of on-screen text?", not "Is there on-screen text?".
- Does it ask one thing? Split a check that asks two or more things.
- Can still frames answer it? Move a check that needs sound to the sound checks. Rewrite a check about motion or change over time so that it compares what the frames show at different times, such as "Is the hull visible in the early frames and gone in the last frame?"; remove it when no frame can show it.
Then read the prompt again and add a check for each point the clip must show that no check covers. Skip notes about the prompt itself, such as retention analysis.
Leave a check that passes the review as it is, and list no change for it.
Answer with JSON only: {"visual": ["every visual check after the review"], "audio": ["every sound check after the review"], "changes": [{"kind": "removed" | "rewritten" | "split" | "moved_to_audio" | "added", "check": "the check as it was, or the added check", "into": ["the checks that replace it; empty for removed and added"], "reason": "one short sentence"}]}

Prompt:
${prompt}

Visual checks:
${list(split.visual)}

Sound checks:
${list(split.audio)}`
}

/**
 * The instruction that asks for one verdict per check.
 * @param atSec - the time of each frame in the picture, in seconds.
 * @param checks - the visual checks.
 * @returns the instruction.
 */
function judgeInstruction(atSec: readonly number[], checks: readonly string[]): string {
  return `The image is a grid of ${atSec.length} frames taken evenly from one generated video clip, in time order: left to right, then top to bottom. The frames are at ${atSec.map(t => t.toFixed(1)).join(', ')} seconds.
For each check, decide from these frames only whether the clip does what it asks:
- "met": the frames clearly show it.
- "not_met": the frames clearly contradict it, or it should be visible and is not.
- "unsure": the frames cannot settle it (too small, too brief to see between frames, or ambiguous).
Give one short sentence of evidence that names the frames you looked at (frame 1 to ${atSec.length}).
Answer with JSON only, one entry per check in check order: {"verdicts": [{"verdict": "met" | "not_met" | "unsure", "evidence": "..."}]}

Checks:
${checks.map((check, index) => `${index + 1}. ${check}`).join('\n')}`
}

/**
 * The JSON object in a model answer, validated.
 * @param text - the answer; a Markdown code fence or words around the object are ignored.
 * @param schema - the expected fields.
 * @param what - what the answer was for, for the error.
 * @returns the validated object.
 * @throws Error when the answer holds no JSON object or the object does not match the schema.
 */
function answerJson<T>(text: string, schema: z<T>, what: string): T {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    // The schema's call signature takes its output type, but the call validates any value and throws on a mismatch.
    return schema(parsed as T)
  } catch (error) {
    throw new Error(`The model did not answer the ${what} with the expected JSON (${String(error)}): ${text.slice(0, 200)}`)
  }
}

/** The content of one user message to the model. */
type UserContent = RequestUserInput['content']

/** The checks of a recorded `inspect.verify` report, read back from the record. */
const VerifiedChecks: z<VerifyReport['checks']> = z.array(z.object({
  check: z.string().required(),
  verdict: z.union(VERDICTS).required(),
  evidence: z.string().default(''),
}))

/** The reviewed checks of a recorded `inspect.verify` report, and how they were made. */
export type ReusableChecks = { visual: string[]; audio: string[]; split: VerifyReport['split']; review_changes: ReviewChange[] }

/** The fields of a recorded `inspect.verify` report that a later verification of the same prompt reuses. */
const RecordedChecks: z<{ prompt: string; checks_from: string | null; checks: VerifyReport['checks']; audio_checks: string[]; split: VerifyReport['split']; review_changes: ReviewChange[] }> = z.object({
  prompt: z.string().required(),
  checks_from: z.union([z.string(), z.const(null)]).default(null),
  checks: VerifiedChecks.required(),
  audio_checks: z.array(z.string()).required(),
  split: SplitAnswer.required(),
  review_changes: ReviewChanges.required(),
})

/**
 * The reviewed checks of the newest done `inspect.verify` record that checked this prompt text.
 * @param records - the project's records, oldest first.
 * @param prompt - the prompt text.
 * @returns the verification that made the checks and the checks, or null when no recorded verification of the prompt
 *   holds reviewed checks.
 */
export function recordedChecks(records: readonly ProjectRecord[], prompt: string): { from: string; checks: ReusableChecks } | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record?.operation !== 'inspect.verify' || record.status !== 'done' || record.report?.['prompt'] !== prompt) continue
    let recorded: ReturnType<typeof RecordedChecks>
    try {
      // The schema checks the recorded JSON; the parameter type only names what it accepts.
      recorded = RecordedChecks(record.report as Parameters<typeof RecordedChecks>[0])
    } catch {
      // A report from before the review lacks its fields, so it has no checks to reuse; an older verification may.
      continue
    }
    return {
      from: recorded.checks_from ?? record.id,
      checks: {
        visual: recorded.checks.map(check => check.check), audio: recorded.audio_checks,
        split: recorded.split, review_changes: recorded.review_changes,
      },
    }
  }
  return null
}

/** The model's rewrite of a prompt. */
const ImproveAnswer: z<{ prompt: string; changes: string[] }> = z.object({
  prompt: z.string().min(1).required(),
  changes: z.array(z.string()).default([]),
})

/** What `inspect.improve_prompt` reports, in the snake_case of tool results. */
type ImproveReport = {
  model: string
  /** The `inspect.verify` record whose verdicts the rewrite answers. */
  verification: string
  prompt: string
  /** One short line per change. */
  changes: string[]
}

/** A reference in a prompt, such as `@[ink-wash style](dv:style/s1)`; the views turn each into a reference chip. */
const REFERENCE = /@\[[^\]]*\]\([^)]*\)/g

/**
 * The instruction that rewrites a prompt.
 * @param prompt - the prompt the clip was rendered from.
 * @param missed - the checks found not met or unsure, each with its verdict and the evidence.
 * @returns the instruction.
 */
function improveInstruction(prompt: string, missed: ReadonlyArray<{ check: string; verdict: Verdict; evidence: string }>): string {
  return `A video model rendered a clip from the prompt below. A check of the clip's frames found that the clip misses these points of the prompt:
${missed.map((check, index) => `${index + 1}. ${check.check} (${check.verdict === 'not_met' ? 'not met' : 'could not be confirmed'}: ${check.evidence})`).join('\n')}

Rewrite the prompt so that a new render is more likely to show these points.
Rules:
- Keep the prompt's sections, labels, subjects and everything the clip already shows; change only what helps the missed points.
- State each missed point earlier, more concretely and more visually; drop or soften wording that pulls the other way.
- Never add what the prompt forbids or rules out (such as people, text or music the prompt says must not appear), even if a missed point seems to ask for it; keep such a point as the prompt states it.
- Keep every reference of the form @[name](target) exactly as written, and add no new reference.
- Write in the prompt's language.
Answer with JSON only: {"prompt": "the whole new prompt", "changes": ["one short line per change"]}

Prompt:
${prompt}`
}

/** What `inspect.image` reports. */
type ImageReport = { question: string; answer: string | null; model: string; unsupported?: string }

/** What `inspect.asset` reports, in the snake_case of tool results. */
type AssetReport = {
  duration_sec: number | null
  video_duration_sec: number | null
  width: number | null
  height: number | null
  has_audio: boolean
  codec: string | null
}

/**
 * The single resolved asset of an input role.
 * @param context - the running call.
 * @param role - the role.
 * @returns the asset.
 * @throws Error when the role has no asset.
 */
function inputAsset(context: Pick<OperationContext, 'inputs'>, role: string): AssetId {
  const asset = context.inputs.find(input => input.role === role)?.resolved_asset
  if (asset === undefined || asset === null) throw new Error(`Input "${role}" is required.`)
  return asset
}

/** The Inspector service: the two read operations and the methods they run. */
export default class DvInspector extends Service {
  static inject = ['dvProject', 'dvAssetPool', 'dvFfmpeg']
  static Config = Config

  /** The context that holds the model services while they are mounted. */
  private modelCtx: Context | null = null

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'dvInspector')
    ctx.effect(() => ctx.dvProject.registerComponent('inspect'), 'dvInspector component')
    ctx.effect(() => ctx.dvProject.registerOperation(this.assetOperation()), 'dvInspector inspect.asset')
    ctx.inject(['llm', 'agentDefaultModel', 'attachments'], (child) => {
      child.effect(() => {
        this.modelCtx = child
        const removeImage = ctx.dvProject.registerOperation(this.imageOperation())
        const removeVerify = ctx.dvProject.registerOperation(this.verifyOperation())
        const removeImprove = ctx.dvProject.registerOperation(this.improveOperation())
        return () => {
          removeImprove()
          removeVerify()
          removeImage()
          this.modelCtx = null
        }
      }, 'dvInspector inspect.image, inspect.verify and inspect.improve_prompt')
    })
  }

  /**
   * Ask the default model a question about an image asset. A model that takes no images does not fail the call: the
   * report's `unsupported` says why, so the agent reads the reason and carries on.
   * @param asset - a PNG, JPEG, WebP or GIF asset.
   * @param question - what to look for.
   * @returns the question, the answer (null when unsupported), and the model.
   * @throws Error for another media type, while the model services are not mounted, or when the model call fails.
   */
  async inspectImage(asset: AssetId, question: string): Promise<ImageReport> {
    const ctx = this.modelCtx
    if (ctx === null) throw new Error('inspect.image needs the llm, agentDefaultModel and attachments services.')
    const assets = this.ctx.dvAssetPool
    const meta = assets.get(asset)
    if (!IMAGE_MEDIA_TYPES.has(meta.mime)) throw new Error(`inspect.image needs a PNG, JPEG, WebP, or GIF image; the input is ${meta.mime}.`)
    const route = ctx.agentDefaultModel.currentSelection()
    const unsupported = this.config.imageInput
      ? await imageRefusal(ctx, route.provider, route.model)
      : 'The agent model of this deployment is configured as text-only; inspect.image cannot look at images here.'
    if (unsupported !== null) return { question, answer: null, unsupported, model: route.model }
    const attachment = await ctx.attachments.saveImage({
      data: assets.read(asset), mediaType: meta.mime as ImageMediaType, name: meta.name,
    })
    const { text: answer } = await this.ask(ctx, [{ type: 'image', attachment }, { type: 'text', text: question }], this.config.maxTokens)
    return { question, answer, model: route.model }
  }

  /**
   * Check a video clip against a prompt: tile evenly spaced frames into one picture, let the default model split the
   * prompt into yes/no checks without the picture, review the checks against the prompt in a request that sees only the
   * prompt and the checks, then answer each reviewed visual check from the picture.
   * @param video - the clip.
   * @param prompt - what the clip should show.
   * @param promptRecord - the record the prompt came from, for the report; null for a prompt the caller passed.
   * @param dir - a directory for the picture.
   * @param signal - cancels the model calls.
   * @param reused - reviewed checks of an earlier verification of the same prompt, which skip the split and the review,
   *   and that verification; default none.
   * @returns the report and the path of the frame picture.
   * @throws Error while the model services are not mounted, when the deployment or the model takes no images, when
   *   the clip has no duration, when a model call fails, or when an answer is not the expected JSON.
   */
  async verifyClip(
    video: AssetId, prompt: string, promptRecord: string | null, dir: string, signal?: AbortSignal,
    reused?: { from: string; checks: ReusableChecks },
  ): Promise<{ report: VerifyReport; picture: string }> {
    const ctx = this.modelCtx
    if (ctx === null) throw new Error('inspect.verify needs the llm, agentDefaultModel and attachments services.')
    if (!this.config.imageInput) throw new Error('The agent model of this deployment is configured as text-only; inspect.verify cannot look at the clip.')
    const route = ctx.agentDefaultModel.currentSelection()
    const refusal = await imageRefusal(ctx, route.provider, route.model)
    if (refusal !== null) throw new Error(refusal)
    const path = this.ctx.dvAssetPool.path(video)
    const probe = await this.ctx.dvFfmpeg.probe(path)
    const duration = probe.videoDurationSec ?? probe.durationSec
    if (duration === null || duration <= 0) throw new Error(`Asset ${video} has no video duration to take frames from.`)
    const count = this.config.verifyFrames
    const step = duration / count
    const atSec = Array.from({ length: count }, (_, index) => Number(((index + 0.5) * step).toFixed(3)))
    const columns = Math.min(this.config.verifyFramesPerRow, count)
    // Seeking half a step in and sampling at count/duration frames per second takes the frame at the middle of each step.
    const filter = `fps=${(1 / step).toFixed(6)},scale=${String(this.config.verifyFrameWidth)}:-2,tile=${String(columns)}x${String(Math.ceil(count / columns))}`
    const picture = (await this.ctx.dvFfmpeg.run({
      argv: ['ffmpeg', '-y', '-loglevel', 'error', '-ss', (step / 2).toFixed(3), '-i', '{{in:0}}', '-vf', filter, '-frames:v', '1', '-q:v', '3', `{{out:${FRAMES_FILE}}}`],
      inputs: [path], outputs: [FRAMES_FILE], dir,
    })).outputs[0] as string
    const made = reused?.checks ?? await this.makeChecks(ctx, prompt, signal)
    const reviewed = { visual: made.visual, audio: made.audio }
    const attachment = await ctx.attachments.saveImage({ data: await readFile(picture), mediaType: 'image/jpeg', name: FRAMES_FILE })
    const judged = reviewed.visual.length === 0
      ? { verdicts: [] }
      : await this.askJson(ctx, [{ type: 'image', attachment }, { type: 'text', text: judgeInstruction(atSec, reviewed.visual) }], JudgeAnswer, 'verdicts', signal)
    if (judged.verdicts.length !== reviewed.visual.length) {
      throw new Error(`The model gave ${String(judged.verdicts.length)} verdicts for ${String(reviewed.visual.length)} checks.`)
    }
    const checks = reviewed.visual.map((check, index) => ({ check, ...judged.verdicts[index] as { verdict: Verdict; evidence: string } }))
    const tally = (verdict: Verdict): number => checks.filter(check => check.verdict === verdict).length
    return {
      picture,
      report: {
        model: route.model, prompt_record: promptRecord, prompt, checks_from: reused?.from ?? null, frames: { count, at_sec: atSec },
        split: made.split, review_changes: made.review_changes, checks, audio_checks: reviewed.audio,
        met: tally('met'), not_met: tally('not_met'), unsure: tally('unsure'),
      },
    }
  }

  /**
   * Split a prompt into yes/no checks, then review them against the prompt in a request that sees only the prompt and
   * the checks.
   * @param ctx - the context that holds the model services.
   * @param prompt - the prompt.
   * @param signal - cancels the model calls.
   * @returns the reviewed checks, the checks as first split, and what the review changed.
   * @throws Error when a model call fails or an answer is not the expected JSON.
   */
  private async makeChecks(ctx: Context, prompt: string, signal: AbortSignal | undefined): Promise<ReusableChecks> {
    const split = await this.askJson(ctx, [{ type: 'text', text: SPLIT_INSTRUCTION + prompt }], SplitAnswer, 'split into checks', signal)
    const reviewed = await this.askJson(ctx, [{ type: 'text', text: reviewInstruction(prompt, split) }], ReviewAnswer, 'review of the checks', signal)
    return {
      visual: reviewed.visual, audio: reviewed.audio, split: { visual: split.visual, audio: split.audio }, review_changes: reviewed.changes,
    }
  }

  /**
   * Rewrite the prompt of a verified clip for the checks that its verification found not met or unsure.
   * @param verification - a done `inspect.verify` record.
   * @param state - the project state that holds the record and the record it took its prompt from.
   * @param signal - cancels the model call.
   * @returns the report with the new prompt.
   * @throws Error while the model services are not mounted, when the record is not a done verification, when every
   *   check was met, when the prompt cannot be found, when the model call fails, or when the answer is not the
   *   expected JSON or adds a reference.
   */
  async improvePrompt(verification: ProjectRecord, state: ProjectState, signal?: AbortSignal): Promise<ImproveReport> {
    const ctx = this.modelCtx
    if (ctx === null) throw new Error('inspect.improve_prompt needs the llm, agentDefaultModel and attachments services.')
    if (verification.operation !== 'inspect.verify' || verification.status !== 'done') {
      throw new Error(`Record ${verification.id} is not a finished inspect.verify record.`)
    }
    const report = verification.report ?? {}
    // The schema checks the recorded JSON; the parameter type only names what it accepts.
    const missed = VerifiedChecks((report['checks'] ?? []) as VerifyReport['checks']).filter(check => check.verdict !== 'met')
    if (missed.length === 0) throw new Error(`Verification ${verification.id} found every check met; there is nothing to improve.`)
    const source = typeof report['prompt_record'] === 'string'
      ? state.components.proj.records.find(record => record.id === report['prompt_record'])?.params['prompt']
      : verification.params['prompt']
    if (typeof source !== 'string' || source === '') throw new Error(`The prompt that verification ${verification.id} checked is not in the project.`)
    const answer = await this.askJson(ctx, [{ type: 'text', text: improveInstruction(source, missed) }], ImproveAnswer, 'rewrite', signal)
    const known = new Set(source.match(REFERENCE) ?? [])
    const added = (answer.prompt.match(REFERENCE) ?? []).filter(reference => !known.has(reference))
    if (added.length > 0) throw new Error(`The rewritten prompt adds references that the prompt does not have: ${added.join(', ')}`)
    const model = ctx.agentDefaultModel.currentSelection().model
    return { model, verification: verification.id, prompt: answer.prompt, changes: answer.changes }
  }

  /**
   * One request to the default model.
   * @param ctx - the context that holds the model services.
   * @param content - the user message.
   * @param maxTokens - the output token cap.
   * @param signal - cancels the request.
   * @returns the text of the answer, without reasoning, and whether the output token cap cut it off.
   * @throws Error when the model call fails or is aborted.
   */
  private async ask(ctx: Context, content: UserContent, maxTokens: number, signal?: AbortSignal): Promise<{ text: string; cut: boolean }> {
    const route = ctx.agentDefaultModel.currentSelection()
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      provider: route.provider, model: route.model,
      ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
      messages: [{ role: 'user', content }], maxTokens, ...signal === undefined ? {} : { signal },
    })) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(`The model call failed: ${finish.failure.message}`)
    return { text: assembler.blocks().flatMap(block => block.type === 'text' ? [block.text] : []).join(''), cut: finish.kind === 'max-tokens' }
  }

  /**
   * One request to the default model whose answer is a JSON object, capped at `verifyMaxTokens`.
   * @param ctx - the context that holds the model services.
   * @param content - the user message.
   * @param schema - the expected fields.
   * @param what - what the answer is for, for the errors.
   * @param signal - cancels the request.
   * @returns the validated object.
   * @throws Error when the model call fails or is aborted, when the cap cuts the answer off, or when the answer is not
   *   the expected JSON.
   */
  private async askJson<T>(ctx: Context, content: UserContent, schema: z<T>, what: string, signal: AbortSignal | undefined): Promise<T> {
    const { text, cut } = await this.ask(ctx, content, this.config.verifyMaxTokens, signal)
    if (cut) {
      throw new Error(`The model reached its output limit of ${String(this.config.verifyMaxTokens)} tokens, reasoning included, before it finished the ${what}; raise verifyMaxTokens.`)
    }
    return answerJson(text, schema, what)
  }

  /**
   * Read an asset's metadata with ffprobe.
   * @param asset - an audio, video or image asset.
   * @returns the duration, the video stream's duration, the frame size, audio presence and video codec; null where
   *   ffprobe reports nothing.
   * @throws FfmpegError when ffprobe cannot read the file.
   */
  async inspectAsset(asset: AssetId): Promise<AssetReport> {
    const probe = await this.ctx.dvFfmpeg.probe(this.ctx.dvAssetPool.path(asset))
    return {
      duration_sec: probe.durationSec, video_duration_sec: probe.videoDurationSec, width: probe.width, height: probe.height,
      has_audio: probe.hasAudio, codec: probe.codec,
    }
  }

  /** The `inspect.image` operation. */
  private imageOperation(): OperationSpec {
    return {
      name: 'inspect.image',
      component: 'inspect',
      version: '1',
      label: { zh: '检查画面', en: 'Inspect image' },
      description: 'Look at an image asset (a still, a reference, the last frame of a shot) and answer a question about it with the '
        + 'default model. To look at a video, grab a still of it with dv_asset_grab_still first.',
      inputs: { image: { type: 'image', required: true, description: 'The image asset.' } },
      params: { question: { type: 'string', description: `What to look for; default: "${DEFAULT_QUESTION}"` } },
      outputs: [],
      deterministic: false,
      resource: 'none',
      readOnly: true,
      summarize: (record) => {
        const answer = record.report?.['answer']
        // A model without image input leaves the answer null.
        return typeof answer === 'string' ? `inspected: ${answer.slice(0, 80)}` : 'inspected: images unsupported'
      },
      execute: async (context): Promise<OperationResult> => {
        const question = typeof context.params['question'] === 'string' ? context.params['question'] : DEFAULT_QUESTION
        return { outputs: [], report: await this.inspectImage(inputAsset(context, 'image'), question) }
      },
    }
  }

  /**
   * The `inspect.verify` operation. The prompt is the call's `prompt`, else the prompt of the record that created the
   * video: its report's `expanded_prompt`, in which references read as names, else its `prompt` parameter.
   * @returns the operation spec.
   */
  private verifyOperation(): OperationSpec {
    return {
      name: 'inspect.verify',
      component: 'inspect',
      version: '1',
      label: { zh: '验证片段', en: 'Verify clip' },
      description: 'Check whether a rendered video clip shows what its prompt asks for: the default model splits the prompt into yes/no '
        + 'checks, reviews them against the prompt, and answers each visual check from evenly spaced frames, as met, not_met or unsure '
        + 'with evidence. Checks of sound are listed but not answered. A later check of the same prompt reuses the earlier checks, so '
        + 'clips of one prompt are judged alike.',
      inputs: { video: { type: 'video', required: true, description: 'The clip, such as the video of a shot.' } },
      params: {
        prompt: { type: 'string', description: 'What the clip should show; default: the prompt of the render that made the clip.' },
        fresh_checks: { type: 'boolean', description: 'Split and review the prompt into new checks instead of reusing the checks of an earlier check of the same prompt; default false.' },
      },
      outputs: [{ role: 'frames', type: 'image' }],
      deterministic: false,
      resource: 'cpu',
      summarize: record => (record.report === undefined
        ? 'verified'
        : `verified: ${String(record.report['met'])} met, ${String(record.report['not_met'])} not met, ${String(record.report['unsure'])} unsure`),
      execute: async (context): Promise<OperationResult> => {
        const video = inputAsset(context, 'video')
        const { prompt, record } = promptOf(context, video)
        const reused = context.params['fresh_checks'] === true ? null : recordedChecks(context.state.components.proj.records, prompt)
        const { report, picture } = await this.verifyClip(video, prompt, record, context.scratchDir, context.signal, reused ?? undefined)
        const frames = context.importAsset({ path: picture }, { mime: 'image/jpeg', name: FRAMES_FILE })
        return { outputs: [frames], report }
      },
    }
  }

  /**
   * The `inspect.improve_prompt` operation. It reads the prompt in its written form, references included, from the
   * record the verification took it from, else from the verification's own `prompt` parameter.
   * @returns the operation spec.
   */
  private improveOperation(): OperationSpec {
    return {
      name: 'inspect.improve_prompt',
      component: 'inspect',
      version: '1',
      label: { zh: '优化 prompt', en: 'Improve prompt' },
      description: 'Rewrite the prompt of a clip that dv_inspect_verify checked, so that a new render is more likely to show the points '
        + 'the check found not met or could not confirm. Returns the new prompt and what changed; it renders nothing.',
      inputs: {},
      params: { verification: { type: 'string', required: true, description: 'The record ID of the dv_inspect_verify call.' } },
      outputs: [],
      deterministic: false,
      resource: 'none',
      summarize: record => (record.report === undefined
        ? 'improved prompt'
        : `improved prompt: ${String(Array.isArray(record.report['changes']) ? record.report['changes'].length : 0)} changes`),
      execute: async (context): Promise<OperationResult> => {
        const id = String(context.params['verification'])
        const verification = context.state.components.proj.records.find(record => record.id === id)
        if (verification === undefined) throw new Error(`Record ${id} is not in the project.`)
        return { outputs: [], report: await this.improvePrompt(verification, context.state, context.signal) }
      },
    }
  }

  /** The `inspect.asset` operation. */
  private assetOperation(): OperationSpec {
    return {
      name: 'inspect.asset',
      component: 'inspect',
      version: '1',
      label: { zh: '检查素材', en: 'Inspect asset' },
      description: 'Read the duration, frame size, codec, and audio presence of a video, audio, or image asset.',
      inputs: { asset: { type: 'any', required: true, description: 'The asset.' } },
      params: {},
      outputs: [],
      deterministic: true,
      resource: 'cpu',
      readOnly: true,
      summarize: record => `inspected ${record.inputs[0]?.resolved_asset?.slice(0, 8) ?? 'asset'}`,
      execute: async (context): Promise<OperationResult> => ({ outputs: [], report: await this.inspectAsset(inputAsset(context, 'asset')) }),
    }
  }
}

/**
 * The prompt `inspect.verify` checks a clip against.
 * @param context - the running call.
 * @param video - the clip.
 * @returns the call's `prompt` with no record, else the prompt of the record that created the clip.
 * @throws Error when the call passes no prompt and the clip's creator has none.
 */
function promptOf(context: Pick<OperationContext, 'params' | 'state'>, video: AssetId): { prompt: string; record: string | null } {
  const passed = context.params['prompt']
  if (typeof passed === 'string' && passed.trim() !== '') return { prompt: passed, record: null }
  const { proj } = context.state.components
  const creator = proj.created_by[video]
  const record = creator === undefined ? undefined : proj.records.find(candidate => candidate.id === creator)
  const expanded = record?.report?.['expanded_prompt']
  const param = record?.params['prompt']
  const prompt = typeof expanded === 'string' && expanded !== '' ? expanded : typeof param === 'string' ? param : ''
  if (record === undefined || prompt === '') {
    throw new Error(`Asset ${video} was not made from a prompt; pass the prompt to check it against.`)
  }
  return { prompt, record: record.id }
}

/**
 * Why the selected model cannot take an image, or null when its catalog entry declares image input.
 * @param ctx - a context with `llm`.
 * @param provider - the route's provider.
 * @param model - the model on the route.
 * @returns the explanation for the report, or null.
 */
async function imageRefusal(ctx: Context, provider: string, model: string): Promise<string | null> {
  const info = await ctx.llm.resolveModelInfo(provider, model)
  if (info.inputModalities?.includes('image') === true) return null
  return `The default model "${model}" does not accept image input; switch to an image-capable model to look at images.`
}
