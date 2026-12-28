---
description: "Inspector component of DreamVerse: the dvInspector service with inspect.image (the default model answers a question about an image), inspect.asset (ffprobe metadata), inspect.verify (the default model checks a rendered clip against its prompt) and inspect.improve_prompt (the default model rewrites the prompt of a verified clip), with their agent tools."
kind: "package-reference"
---

# @dv/inspector

English | [中文](README.zh.md)

## Summary

Use this package to let the agent and the user look at project assets and check rendered clips against their prompts without changing the project. It registers four operations with `dvProject`, which become agent tools: `inspect.image`, where the default model answers a question about an image; `inspect.asset`, which reads ffprobe metadata; `inspect.verify`, where the default model checks a rendered clip against its prompt; and `inspect.improve_prompt`, where the default model rewrites the prompt of a verified clip. The first two write no record; the last two write records whose reports hold the result. The component has no reducer.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin after `@dv/project`, `@dv/ffmpeg`, and `@dv/asset-pool`. `inspect.asset` is always registered; `inspect.image`, `inspect.verify`, and `inspect.improve_prompt` are registered while `llm`, `agentDefaultModel`, and `attachments` are mounted.

```yaml
- id: dv-inspector
  name: '@dv/inspector'
  config:
    imageInput: true
```

| Field | Default | Meaning |
| --- | --- | --- |
| `maxTokens` | `1024` | The output token cap of one `inspect.image` answer |
| `imageInput` | `true` | Whether the agent model accepts images; `false` makes `inspect.image` answer with `report.unsupported` instead of calling the model, and makes `inspect.verify` fail |
| `verifyFrames` | `8` | How many evenly spaced frames of a clip `inspect.verify` shows the model |
| `verifyFrameWidth` | `672` | The width in pixels of each frame in the `inspect.verify` picture; the height keeps the clip's aspect ratio |
| `verifyFramesPerRow` | `4` | How many frames one row of the `inspect.verify` picture holds |
| `verifyMaxTokens` | `32768` | The output token cap, reasoning included, of each model answer of `inspect.verify` and of the `inspect.improve_prompt` answer |

| Operation | Tool | Inputs and params | Report |
| --- | --- | --- | --- |
| `inspect.image` | `dv_inspect_image` | input `image` (PNG, JPEG, WebP or GIF), param `question` (a default question asks for the subject, framing, lighting, and flaws) | `{question, answer, model, unsupported?}` |
| `inspect.asset` | `dv_inspect_asset` | input `asset` (video, audio or image) | `{duration_sec, video_duration_sec, width, height, has_audio, codec}` |
| `inspect.verify` | `dv_inspect_verify` | input `video`; param `prompt` (default: the prompt of the render that made the clip), param `fresh_checks` (default `false`) | `{model, prompt_record, prompt, checks_from, frames, split, review_changes, checks, audio_checks, met, not_met, unsure}`; output `frames`, the frame picture |
| `inspect.improve_prompt` | `dv_inspect_improve_prompt` | param `verification`, the record ID of a finished `inspect.verify` call that found a check not met or unsure | `{model, verification, prompt, changes}` |

In an `inspect.verify` report, `checks` lists each visual check with its `verdict` (`met`, `not_met`, or `unsure`) and its `evidence`; `audio_checks` lists the checks that need the clip's sound, which the frames cannot answer; `split` holds the checks as the model first split the prompt; `review_changes` lists what the review of those checks changed, each with `kind` (`removed`, `rewritten`, `split`, `moved_to_audio`, or `added`), `check`, `into`, and `reason`; `checks_from` is the verification whose checks this one reused, else null. The service methods `inspectImage(asset, question)`, `inspectAsset(asset)`, and `improvePrompt(verification, state)` return the same reports to other callers. The operations declare the labels that the interface shows in place of their tool names: 检查画面 / Inspect image, 检查素材 / Inspect asset, 验证片段 / Verify clip, and 优化 prompt / Improve prompt. The shot editor of [`@dv/ui-shot-render`](../ui-shot-render/README.md) runs the last two.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`inspectImage` saves the image through the attachment service, as every model-visible image is saved, and sends one request through `ctx.llm.stream()` with the provider, model, and reasoning effort of `ctx.agentDefaultModel.currentSelection()`, no system prompt, `maxTokens`, and one user message with the image followed by the question. When `imageInput` is `false`, or the selected model's catalog entry declares no image input, no request is sent and `unsupported` explains why, so the agent reads the reason instead of a failed call. `inspectAsset` probes the asset's file in the asset pool and returns the fields in snake_case.

`inspect.verify` takes the prompt from its `prompt` param, else from the record that rendered the clip: its report's `expanded_prompt`, in which references read as names, else its `prompt` param; it fails when none has one. ffmpeg tiles `verifyFrames` evenly spaced frames of the clip, each `verifyFrameWidth` pixels wide, into one JPEG picture, `verifyFramesPerRow` frames to a row. The default model then answers up to three requests, each capped at `verifyMaxTokens`:

1. The split: the prompt alone, which the model splits into yes/no visual checks and sound checks.
2. The review: the prompt and the split checks, without the picture. The model removes checks that the prompt does not ask for, rewrites flipped ones so that yes means the clip does what the prompt asks, splits compound ones, moves sound checks to the sound list, rewrites checks of motion as comparisons between frames, adds missing ones, and gives the reason of each change.
3. The judgment: the picture with the time of each frame and the reviewed visual checks, which the model answers one by one.

Before the split, the operation looks for the newest finished `inspect.verify` record whose report checked the same prompt text and holds reviewed checks; unless `fresh_checks` is `true`, it reuses that record's checks, split, and review changes, sends only the judgment, and sets `checks_from` to the record that made the checks, so that every clip of one prompt is judged by the same checks. A report from before the review has no checks to reuse. An answer cut off at `verifyMaxTokens` fails the operation with an error that names the limit, and so does an answer that is not the expected JSON or that gives a different number of verdicts than checks.

`inspect.improve_prompt` reads the written prompt, references included, from the record that the verification checked, else from the verification's own `prompt` param, and sends the model the prompt with the checks not met or unsure and their evidence. The model returns the new prompt and a list of changes; the operation fails when the new prompt adds a reference that the prompt does not have, or when the verification found every check met. Nothing is rendered.

| File | Content |
| --- | --- |
| [`src/index.ts`](src/index.ts) | `dvInspector`: the four operations and their service methods |

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@dv/project`](../project/README.md): operations, read-only runs, and agent tools.
- [`@dv/ffmpeg`](../ffmpeg/README.md): `probe` and the frame picture of `inspect.verify`.
- [`@dv/ui-shot-render`](../ui-shot-render/README.md): the shot editor's verification and prompt history.
- [`@dv/asset-pool`](../asset-pool/README.md): the asset files this component reads.
- [`COMPONENT-TEMPLATE.md`](../COMPONENT-TEMPLATE.md): this package is the reference layout of a component.

-----

<a id="model-experience"></a>
## Model Experience

### Tool definitions

#### What the model sees

Four tools in the format `@dv/project` gives every operation tool. The descriptions of `dv_inspect_image` and `dv_inspect_asset` end with "A read that writes no record.", and neither takes `supersedes` or `based_on`. `dv_inspect_image` looks at the input `image` and answers the param `question` (default: "Describe this image: the subject, the framing, the lighting, and anything that looks wrong."); its description tells the agent to grab a still with `dv_asset_grab_still` to look at a video. `dv_inspect_asset` reads the duration, frame size, codec, and audio presence of the input `asset`. `dv_inspect_verify` checks the input `video` against its prompt and says that a later check of the same prompt reuses the earlier checks; it takes `prompt` and `fresh_checks`. `dv_inspect_improve_prompt` takes `verification`, the record ID of a `dv_inspect_verify` call, and says that it renders nothing. `dv_inspect_image`, `dv_inspect_verify`, and `dv_inspect_improve_prompt` are listed only while `llm`, `agentDefaultModel` and `attachments` are mounted.

#### Token effect

About 700 tokens for the four definitions, fixed while the plugin is mounted; the shared arguments of `@dv/project` add about 200 tokens to each definition.

#### KV Cache effect

The definitions sit in the stable tool section of every agent request; mounting or removing the plugin, or the model services that `dv_inspect_image` needs, changes the tool list and invalidates the cached prefix from the tool section on.

### Tool results

#### What the model sees

A call returns one text block: `done: dv_inspect_image answered` (or `dv_inspect_asset`), the params, and the report: `question`, `answer` and `model` for an image, with `unsupported` instead of an answer when the default model takes no images; `duration_sec`, `video_duration_sec`, `width`, `height`, `has_audio` and `codec` for an asset; the verification report for `dv_inspect_verify`; the new prompt and its changes for `dv_inspect_improve_prompt`.

#### Token effect

About 60 tokens per call plus the answer, which the `maxTokens` setting caps (default 1024). A `dv_inspect_verify` result grows with the prompt: about 40 tokens per check for the split, the review changes, and the verdicts with their evidence, so about 3,000 tokens for a prompt of 35 checks. A `dv_inspect_improve_prompt` result is about as long as the prompt plus its list of changes.

#### KV Cache effect

The result is appended to the conversation after the call; the cached prefix stays intact.

### Image question request

#### What the model sees

`dv_inspect_image` sends the default model of the agent one user message with the image as an attachment and the question as text, with no system prompt and no tools, and puts the text of the reply into the report.

#### Token effect

The image costs what the model charges for one image, the question a few dozen tokens, and the answer at most `maxTokens`. A model without image input, or `imageInput: false`, sends no request.

#### KV Cache effect

An independent request outside the agent's conversation; it does not touch the agent's cached prefix.

### Verification requests

#### What the model sees

`dv_inspect_verify` sends the default model of the agent up to three independent requests, each one user message with no system prompt and no tools: the split instruction with the prompt; the review instruction with the prompt and the numbered visual and sound checks; and the frame picture as an attachment with the time of each frame and the numbered reviewed visual checks. Each asks for JSON only. A call that reuses earlier checks sends only the last request.

#### Token effect

Measured on a prompt of about 35 checks with a reasoning model: the split about 3,000 to 4,000 tokens, the review about 13,000 tokens, of which about 12,000 are reasoning, and the judgment the picture plus about 40 tokens per check. A full verification took about 80 seconds, and one that reuses the checks about 20 seconds.

#### KV Cache effect

Independent requests outside the agent's conversation; they do not touch the agent's cached prefix.

### Prompt rewrite request

#### What the model sees

`dv_inspect_improve_prompt` sends one user message with no system prompt and no tools: the rewrite instruction, the prompt, and the checks not met or unsure with their evidence. It asks for JSON with the new prompt and the list of changes.

#### Token effect

The prompt and the missed checks in, the new prompt and the changes out, at most `verifyMaxTokens` with reasoning.

#### KV Cache effect

An independent request outside the agent's conversation; it does not touch the agent's cached prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One image per call**: `inspect.image` takes one image and one question; the answer is capped by `maxTokens`.
- **Videos are not shown to the model**: to look at a video, the agent first grabs a still of it with `dv_asset_grab_still`; `inspect.verify` shows the model a picture of evenly spaced frames, so it cannot see what happens between them.
- **Sound is not checked**: `inspect.verify` lists the checks of sound and leaves them unanswered.
- **Verdicts vary between runs**: reusing the checks of one prompt keeps the questions the same, but the model can still answer a check differently on two runs of the same clip, and tends to agree with how a check is phrased.
- **Reuse matches the exact prompt text**: a prompt that differs by one character gets its own checks.
