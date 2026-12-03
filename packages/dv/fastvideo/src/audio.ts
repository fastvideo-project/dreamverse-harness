/**
 * The `t2a` entries of `@dv/fastvideo`: music and sound effects from a prompt on a FastVideo server that runs a Stable
 * Audio workload. An entry checks the served alias on `GET /v1/model_info` and renders one WAV clip per request with one
 * `POST /v1/videos/sync`, with the duration read from the clip's WAV header. FastVideo publishes no audio limits, so the
 * longest clip of each model is a fact of `AUDIO_MODELS`, fixed by the model's sample window.
 *
 * @module @dv/fastvideo/audio
 */
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { AudioModelFacts, AudioRequest, GeneratedAudio } from '@dv/audio-generate'
import { backendErrorText, fetchUntimed } from '@dv/fastvideo-generation-client'
import { wavDurationSec } from '@dv/ffmpeg'
import type { ModelEntry } from '@dv/models'
import { extraProblems, promptSkill, type SkillFile } from './entry-parts.ts'

/** The server of one audio model. */
export interface AudioServer {
  /** HTTP base URL of the FastVideo server, such as `http://127.0.0.1:8033`. */
  baseUrl: string
  /** Exact model alias that `GET /v1/model_info` reports as `served_model_name`. */
  modelId: string
}

/** One audio model that the plugin serves: the rules that no FastVideo endpoint lists. */
interface ServedAudio {
  description: string
  /** The longest clip in seconds: the model's sample window divided by its sample rate, rounded down. */
  maxDurationSec: number
  /**
   * The parameters that the agent may set in `extra`. `duration_sec` becomes `audio_end_in_s`; the others keep the
   * names of the FastVideo request fields.
   */
  extra: ParameterSchemaSpec
  skill: SkillFile
}

/** The audio models that the plugin serves, by model name. */
export const AUDIO_MODELS: Record<string, ServedAudio> = {
  'stable-audio-open-1.0': {
    description: 'Stable Audio Open 1.0: sound effects, ambience, field recordings and instrumental music from an English '
      + 'description of the sound, in 44.1 kHz stereo. Better at sound effects and ambience than at music. It cannot '
      + 'speak or sing; use a speech model for voices. It takes a seed: the same prompt, seed and extra give the same clip.',
    // 2,097,152 samples at 44,100 Hz: 47.55 seconds.
    maxDurationSec: 47,
    extra: {
      duration_sec: { type: 'number', description: 'Required: the clip length in seconds, above 0 and at most 47.' },
      negative_prompt: { type: 'string', description: 'Sounds to keep out of the clip, such as "vocals, distortion".' },
      num_inference_steps: {
        type: 'integer', description: 'Denoising steps from 1 to 200; fewer is faster and rougher. Omitted, the server default.',
      },
      guidance_scale: {
        type: 'number', description: 'How closely the clip follows the prompt, from 0 to 20. Omitted, the server default.',
      },
    },
    skill: {
      name: 'stable-audio-open-prompting',
      description: 'Prompt rules for model stable-audio-open-1.0 for task t2a: how to describe a sound effect, an '
        + 'ambience or a music cue, and how to choose its length.',
      file: 'stable-audio-open-prompting.md',
    },
  },
}

/** The route that renders one clip. */
const ROUTE = 'POST /v1/videos/sync'

/** The response of `fetchUntimed`. */
type FastvideoResponse = Awaited<ReturnType<typeof fetchUntimed>>

/**
 * Send one request to a FastVideo server.
 * @returns the response with status 200.
 * @throws Error naming the server that cannot be reached, or the route and the HTTP status with the server's text.
 */
async function call(
  baseUrl: string, path: string, init: { method?: string; body?: string; signal?: AbortSignal } = {},
): Promise<FastvideoResponse> {
  const response = await fetchUntimed(new URL(path, baseUrl), {
    ...init, ...init.body === undefined ? {} : { headers: { 'content-type': 'application/json' } },
  }).catch((error: unknown) => {
    throw new Error(`The FastVideo server at ${baseUrl} cannot be reached.`, { cause: error })
  })
  if (response.status === 200) return response
  throw new Error(`FastVideo ${init.method ?? 'GET'} ${path} at ${baseUrl} returned HTTP ${response.status}: ${await backendErrorText(response)}`)
}

/**
 * Check that the server serves the configured alias. The check is needed because the config can point a model at the
 * server of another model.
 * @throws Error naming the served alias when it differs from `server.modelId`, or as {@link call} throws.
 */
async function checkServed(server: AudioServer): Promise<void> {
  const info = await (await call(server.baseUrl, '/v1/model_info')).json() as { served_model_name?: unknown }
  if (info.served_model_name === server.modelId) return
  throw new Error(`The FastVideo server at ${server.baseUrl} serves ${JSON.stringify(info.served_model_name)}, not `
    + `${server.modelId}; the dv-fastvideo audioModels config points this model at the wrong server.`)
}

/**
 * The problems of one request, each one agent-facing sentence: the problems of `extraProblems`, a missing
 * `duration_sec`, and each number outside its range.
 */
function problems(model: string, served: ServedAudio, request: AudioRequest): string[] {
  const found = extraProblems(model, 't2a', served.extra, request.extra)
  // ParameterSchemaSpec has no numeric range; the server answers values outside these ranges with HTTP 400 or 422.
  const { duration_sec: duration, num_inference_steps: steps, guidance_scale: guidance } = request.extra
  // The server would render its configured default length, which no call states.
  if (duration === undefined) found.push(`Set extra.duration_sec to the clip length in seconds, above 0 and at most ${served.maxDurationSec}.`)
  if (typeof duration === 'number' && !(duration > 0 && duration <= served.maxDurationSec)) {
    found.push(`extra."duration_sec" must be above 0 and at most ${served.maxDurationSec}; split a longer sound into several clips.`)
  }
  if (typeof steps === 'number' && !(steps >= 1 && steps <= 200)) found.push('extra."num_inference_steps" must be from 1 to 200.')
  if (typeof guidance === 'number' && !(guidance >= 0 && guidance <= 20)) found.push('extra."guidance_scale" must be from 0 to 20.')
  return found
}

/**
 * Render one request with one `POST /v1/videos/sync`. The clip starts at 0 seconds and ends at `extra.duration_sec`.
 * @returns the WAV clip and its duration from its header.
 * @throws the signal's reason on abort; Error when the answer is not `audio/wav`, is not a WAV file with a duration, or
 *   holds no samples; else as {@link call} throws.
 */
async function generate(server: AudioServer, request: AudioRequest, signal?: AbortSignal): Promise<GeneratedAudio> {
  const { duration_sec: duration, ...extra } = request.extra
  try {
    const response = await call(server.baseUrl, '/v1/videos/sync', {
      method: 'POST',
      body: JSON.stringify({
        ...extra, model: server.modelId, prompt: request.prompt, seed: request.seed, audio_start_in_s: 0, audio_end_in_s: duration,
      }),
      ...signal === undefined ? {} : { signal },
    })
    const mime = response.headers.get('content-type') ?? ''
    if (mime !== 'audio/wav') throw new Error(`FastVideo ${ROUTE} at ${server.baseUrl} answered ${mime || 'no content type'}, not audio/wav.`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const durationSec = wavDurationSec(bytes)
    if (durationSec === null) throw new Error(`FastVideo ${ROUTE} at ${server.baseUrl} answered with a body that is not a WAV file.`)
    if (durationSec === 0) throw new Error(`FastVideo ${ROUTE} at ${server.baseUrl} answered with an empty WAV clip.`)
    return { bytes, mime: 'audio/wav', durationSec }
  } catch (error) {
    // An abort rejects the fetch or the body read with an AbortError.
    if (signal?.aborted === true) throw signal.reason
    throw error
  }
}

/**
 * The catalog entry of one audio model.
 * @param model - a model name of `AUDIO_MODELS`.
 * @param served - the rules of the model.
 * @param server - the server of the model.
 * @returns the `t2a` entry.
 */
export function audioEntry(model: string, served: ServedAudio, server: AudioServer): ModelEntry<'t2a'> {
  return {
    modality: 'audio', task: 't2a', provider: 'fastvideo', hosting: 'self-hosted', model, description: served.description,
    promptSkill: promptSkill(served.skill),
    async facts(): Promise<AudioModelFacts> {
      await checkServed(server)
      return { modelId: server.modelId }
    },
    async schema(): Promise<JsonValue> {
      await checkServed(server)
      return { duration_sec: { max: served.maxDurationSec }, extra: JSON.parse(JSON.stringify(served.extra)) as JsonValue }
    },
    validateGenerationRequest: request => Promise.resolve(problems(model, served, request)),
    render: (request, signal) => generate(server, request, signal),
  }
}
