---
description: "Audio component of DreamVerse: the dvAudioGenerate service declares the audio primitive and task t2a in the model catalog of @dv/models and owns the operation audio.generate, which generates one audio clip, such as speech, music or a sound effect, from a prompt with the model the call names by its catalog key, and the agent tool dv_audio_generate."
kind: "package-reference"
---

# @dv/audio-generate

English | [中文](README.zh.md)

## Summary

Use this package to generate audio clips: speech, music or sound effects. It declares the generation primitive `audio` and the task `t2a` in the model catalog of [`@dv/models`](../models/README.md), and its one operation, `audio.generate` (tool `dv_audio_generate`), generates one clip from a prompt with the catalog entry named by the required params `modality`, `task`, `provider` and `model`. The clip is the record's one output, with its duration. The operation reports a seed, which entries whose backend takes no seed ignore. It exists while the catalog holds a model of task `t2a`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin after `@dv/project`, `@dv/models` and `@dv/asset-pool`, and mount a provider plugin that registers a model of task `t2a`, such as the speech model of [`@dv/sglang-omni`](../sglang-omni/README.md) or Stable Audio Open of [`@dv/fastvideo`](../fastvideo/README.md). `audio.generate` is registered while the catalog holds at least one model of task `t2a` (`dvModels.whileServing`). The operation carries the label 生成音频 / Generate audio, and the service labels task `t2a` in the catalog with `dvModels.labelTasks` while it lives: 文字生成音频 / Audio from text.

```yaml
- id: dv-audio-generate
  name: '@dv/audio-generate'
```

The plugin has no configuration.

| Operation | Tool | Inputs and params | Outputs and report |
| --- | --- | --- | --- |
| `audio.generate` | `dv_audio_generate` | no inputs; params `modality`, `task`, `provider` and `model` (required: the key of a catalog entry, as `dv_models_list` lists it), `prompt` (required: written as the model's prompt skill says, the text to speak for a speech model or a description of the sound for other models), `seed` (integer; omitted, a random seed), `extra` (the model's own parameters, as `dv_models_get` lists them) | output `audio`, one `audio/wav` asset named `<record ID, 8 characters>.wav` with its `duration_sec`; report `{seed, model_id, duration_sec}` |

The operation uses the GPU and is not deterministic. The `seed` param of `@dv/generation` follows `prompt`: the call's seed, else a random one, reaches the entry as `AudioRequest.seed` and the report as `seed`. An entry whose backend takes a seed, such as Stable Audio Open of `@dv/fastvideo`, sends it and says so in its description; the speech entries of `@dv/sglang-omni`, `@dv/vllm-omni` and `@dv/openrouter` do not send it, so the same prompt gives a different clip. Workflows call the `GenerationApi` methods of [`@dv/generation`](../generation/README.md) on `dvAudioGenerate`: `render`, `check` and `parseInputs`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The package declares the primitive row `audio` of `PrimitiveTypes` through declaration merging: facts `AudioModelFacts` (`modelId`), request `AudioRequest` (`prompt`, `seed` and `extra`), result `Promise<GeneratedAudio>` (the bytes, `mime: 'audio/wav'`, and `durationSec`), and no entry fields. It maps task `t2a` to that row in `TaskMap`. `defineGeneration` of `@dv/generation` builds the service from the declaration of `audio.generate`. A call looks up the catalog entry of the named key with `dvModels.resolve`, reads its facts, and builds the request from the trimmed prompt and the `extra` values; an empty prompt is refused with "The prompt is empty; write the text to speak or the sound to make.". The entry's `validateGenerationRequest(request)` judges the prompt and `extra` before any record, and again before the entry's `render(request, signal)`. The declaration's `toOutputs` imports the clip through `importOne` with its duration, so the asset pool never probes the clip. `wavDurationSec(bytes)` reads the duration of a PCM WAV clip from its header for the provider plugins: the size of the `data` chunk divided by the byte rate of the `fmt ` chunk, with other chunks skipped by their sizes; it returns null for bytes that hold no complete `data` chunk after a `fmt ` chunk of at least 16 bytes.

| File | Content |
| --- | --- |
| [`src/index.ts`](src/index.ts) | `dvAudioGenerate`: the primitive row `audio` and task `t2a`, the types `AudioModelFacts`, `AudioRequest` and `GeneratedAudio`, `wavDurationSec`, and the declaration of `audio.generate` (request, stored output and summary) |
| [`tests/audio-generate.spec.ts`](tests/audio-generate.spec.ts) | A Loader composition with the tool registry, Project, ffmpeg, the asset pool, the catalog and the service against a fake `t2a` model; it pins the texts that the agent reads and the removal on disposal |

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@dv/project`](../project/README.md): operations and agent tools.
- [`@dv/models`](../models/README.md): the model catalog, with `dv_models_list` and `dv_models_get`.
- [`@dv/generation`](../generation/README.md): the helper that builds the service, its checks and its `GenerationApi`.
- [`@dv/sglang-omni`](../sglang-omni/README.md): a provider plugin that registers a `t2a` speech model and its prompt skill.
- [`@dv/fastvideo`](../fastvideo/README.md): a provider plugin that registers Stable Audio Open for task `t2a`, a model that takes a seed.

-----

<a id="model-experience"></a>
## Model Experience

### Tool definitions

#### What the model sees

One tool, `dv_audio_generate`, while the catalog holds a model of task `t2a`, in the format `@dv/project` gives every operation tool. The params are `modality`, `task`, `provider`, `model`, `prompt`, `seed` and `extra`; the four key params, `seed` and `extra` keep the descriptions of `@dv/generation`. The `prompt` param reads "The prompt, written as the prompt skill that dv_models_list names for the model says: the text to speak for a speech model, a description of the sound for other models.".

##### Verbatim tool description

```markdown
Generate one audio clip, such as speech, music or a sound effect, from the prompt with a t2a model from dv_models_list; modality, task, provider and model name it and are required. Choose the model by its description: a speech model speaks the prompt, and a music or sound-effect model makes the sound the prompt describes. Before the first call for a model, load the prompt skill that dv_models_list names for it, because each model reads the prompt in its own way. dv_models_get lists the model's own parameters for extra. The clip is the one output; the result gives its duration. You cannot hear the clip, so ask the user which take to keep. A model whose description says that it takes a seed gives the same clip for the same prompt, seed and extra; other models give a new take on every call. Uses the GPU.
```

#### Token effect

About 640 tokens for the definition, the shared arguments of `@dv/project` included, fixed while the plugin and at least one model of task `t2a` are mounted.

#### KV Cache effect

The definition sits in the stable tool section of every agent request. The first registered or last removed `t2a` model adds or removes the tool, which changes the tool list and invalidates the cached prefix from the tool section on; other registrations leave the definition unchanged.

### Tool results

#### What the model sees

A call returns one text block: `done <record>: audio "<prompt>" (<duration, one decimal>s)`, with the prompt written by `quotePrompt(prompt, 60)` of `@dv/generation`, the line `- audio: <asset ID> (audio/wav) <asset URL>`, the params, and the report `{"seed":<seed>,"model_id":"<the backend's model ID>","duration_sec":<seconds>}`. A call that the model's validation refuses is refused before any record with "Model <modality>/<task>/<provider>/<model> cannot generate this: <problems> Nothing was generated; change the inputs or params, then call again."; an empty prompt is refused with "The prompt is empty; write the text to speak or the sound to make." and the same closing sentence. A failed render fails the record, and the tool error is the model's message.

#### Token effect

About 140 tokens of text per call; a refusal is about 30 to 80 tokens.

#### KV Cache effect

Each result is appended to the conversation after its call; the cached prefix stays intact.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The agent cannot hear a clip**: the result carries the duration and no transcript, so the agent cannot judge a take; the tool description tells it to ask the user which take to keep.
