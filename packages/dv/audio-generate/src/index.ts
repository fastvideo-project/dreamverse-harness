/**
 * The Audio component of DreamVerse as the `dvAudioGenerate` Cordis service. It declares the `audio` generation
 * primitive and task `t2a` in the catalog of `@dv/models`, and owns one operation, `audio.generate` (tool
 * `dv_audio_generate`): one audio clip, such as speech, music or a sound effect, from a prompt, rendered by the catalog
 * entry whose key the call names. The prompt is written as the model's prompt skill describes: the text to speak for a
 * speech model, a description of the sound for other models. The clip becomes the record's one output with its
 * duration. The operation draws and reports a seed; an entry whose backend takes no seed ignores it, so each of its
 * calls is a new take. The operation exists while the catalog holds a model of task `t2a`.
 *
 * @module @dv/audio-generate
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineGeneration, importOne, quotePrompt } from '@dv/generation'
import type { OperationContext, OperationResult, ProjectRecord } from '@dv/project'

declare module '@dv/models' {
  interface PrimitiveTypes {
    audio: {
      modality: 'audio'
      facts: AudioModelFacts
      request: AudioRequest
      result: Promise<GeneratedAudio>
      entry: Record<never, never>
    }
  }
  interface TaskMap {
    t2a: 'audio'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Audio component: one clip per `audio.generate` call. */
    dvAudioGenerate: DvAudioGenerate
  }
}

/** The facts of an audio entry that a request is built from. */
export interface AudioModelFacts {
  /** The backend's model ID, which the record report keeps (`model_id`). */
  modelId: string
}

/** One audio request: the prompt, the seed, and the model's own parameters. */
export interface AudioRequest {
  prompt: string
  /** The call's `seed` param, else a random one; an entry whose backend takes no seed ignores it. */
  seed: number
  /** Values of the model's own parameters, which the entry's `schema()` describes. */
  extra: Record<string, unknown>
}

/**
 * One rendered clip. Its duration is required, because generated assets are never probed and an audio asset without a
 * duration shows none on the canvas and in the agent's tool result.
 */
export interface GeneratedAudio {
  bytes: Uint8Array
  mime: 'audio/wav'
  /** The clip's length in seconds, read from the audio the backend returned. */
  durationSec: number
}

/**
 * The duration of a PCM WAV file from its header: the size of its `data` chunk divided by the byte rate of its `fmt `
 * chunk. It walks the chunks by their sizes, with the pad byte of an odd size, so a chunk such as `LIST` before `data`
 * is skipped, and it stops at a chunk that the bytes do not hold in full.
 * @param wav - the bytes of the file.
 * @returns the seconds; null when the bytes are not RIFF/WAVE or hold no complete `data` chunk after a `fmt ` chunk of at
 *   least the 16 bytes of PCM.
 */
export function wavDurationSec(wav: Uint8Array): number | null {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  const tag = (at: number): string => String.fromCharCode(...wav.subarray(at, at + 4))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
  let byteRate = 0
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const size = view.getUint32(at + 4, true)
    if (at + 8 + size > wav.byteLength) return null
    if (tag(at) === 'fmt ') byteRate = size >= 16 ? view.getUint32(at + 16, true) : 0
    if (tag(at) === 'data') return byteRate > 0 ? size / byteRate : null
    at += 8 + size + size % 2
  }
  return null
}

function audioRequest(params: Record<string, unknown>, seed: number): AudioRequest {
  const prompt = typeof params['prompt'] === 'string' ? params['prompt'].trim() : ''
  if (prompt === '') throw new Error('The prompt is empty; write the text to speak or the sound to make.')
  return { prompt, seed, extra: (params['extra'] ?? {}) as Record<string, unknown> }
}

async function storeAudio(_ctx: Context, run: OperationContext, result: Promise<GeneratedAudio>,
  facts: AudioModelFacts): Promise<OperationResult> {
  const clip = await result
  const asset = importOne(run, { bytes: clip.bytes, mime: clip.mime, durationSec: clip.durationSec })
  return { outputs: [asset], report: { model_id: facts.modelId, duration_sec: clip.durationSec } }
}

function summarize(record: ProjectRecord): string {
  const duration = record.report?.['duration_sec']
  return `audio ${quotePrompt(String(record.params['prompt']), 60)} (${typeof duration === 'number' ? duration.toFixed(1) : '?'}s)`
}

/** The Audio service: the `audio.generate` operation and the `GenerationApi` methods for workflows. */
export default class DvAudioGenerate extends defineGeneration({
  service: 'dvAudioGenerate',
  component: 'audio',
  operation: 'audio.generate',
  node: { kind: 'audio', column: 2 },
  primitive: 'audio',
  tasks: { t2a: { zh: '文字生成音频', en: 'Audio from text' } },
  label: { zh: '生成音频', en: 'Generate audio' },
  description: 'Generate one audio clip, such as speech, music or a sound effect, from the prompt with a t2a model from '
    + 'dv_models_list; modality, task, provider and model name it and are required. Choose the model by its '
    + 'description: a speech model speaks the prompt, and a music or sound-effect model makes the sound the prompt '
    + 'describes. Before the first call for a model, load the prompt skill that dv_models_list names for it, because '
    + 'each model reads the prompt in its own way. dv_models_get lists the model\'s own parameters for extra. The clip is '
    + 'the one output; the result gives its duration. You cannot hear the clip, so ask the user which take to keep. A '
    + 'model whose description says that it takes a seed gives the same clip for the same prompt, seed and extra; '
    + 'other models give a new take on every call.',
  params: {
    prompt: {
      type: 'string', required: true,
      description: 'The prompt, written as the prompt skill that dv_models_list names for the model says: the text to '
        + 'speak for a speech model, a description of the sound for other models.',
    },
  },
  inputs: {},
  outputs: [{ role: 'audio', type: 'audio' }],
  toRequest: (_facts, params, _inputs, seed) => audioRequest(params, seed),
  toOutputs: storeAudio,
  summarize,
}) {}
