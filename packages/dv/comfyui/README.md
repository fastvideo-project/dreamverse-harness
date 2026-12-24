---
description: "Connect a running ComfyUI worker and dynamically register arbitrary user-uploaded ComfyUI workflows (video, image, and audio) into the DreamVerse model catalog alongside built-in FastH3 V2."
kind: "package-reference"
---

# @dv/comfyui

English | [中文](README.zh.md)

## Summary

Connect any running ComfyUI worker and import arbitrary ComfyUI workflows (UI-format JSON, API-format JSON, or ComfyUI-generated PNGs) into DreamVerse without writing per-workflow provider code. Imported workflows are persisted on disk, automatically analyzed via ComfyUI's `/object_info`, and dynamically registered into `dvModels`, `dv_models_list`, and the chat composer model pickers alongside the built-in **FastH3 V2 (ComfyUI)** workflow.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### When to choose it

Use `@dv/comfyui` when you want DreamVerse to render videos (`t2v`, `i2v`, `l2v`, `fl2v`, `ref2v`, `v2v`), images (`t2i`), or audio (`t2a`) through your own local or remote ComfyUI GPU worker (ComfyUI 0.36.0 or later).

The built-in **FastH3 V2 (ComfyUI)** workflow uses the four files from the [FastH3 text-to-video workflow](https://comfy.org/hub/workflows/fastvideo-fasth3-text-to-video-4707fc533d15/):

| Directory under `ComfyUI/models` | File |
| --- | --- |
| `diffusion_models` | `fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors` |
| `text_encoders` | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` |
| `vae` | `minimax_h3_video_vae_fp16.safetensors` |
| `vae` | `minimax_h3_audio_vae_fp32.safetensors` |

### Minimal configuration

Start ComfyUI on your GPU worker:

```sh
python main.py --listen 127.0.0.1 --port 8188
```

Either set `DV_COMFYUI_URL` when launching the [DreamVerse bundle](../../bundle/dv/README.md) or configure the worker URL directly in **Settings → ComfyUI workflows** (provided by `@dv/ui-comfyui`). Drag and drop any `.json` (UI or API format) or ComfyUI `.png` file to import it.

For `ref2v`, you can supply different media types in any order. References of the same type fill matching inputs in request order. Reimport a saved workflow to refresh its inferred frame rate and shared audio and video frame counts.

| Field | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `""` | HTTP(S) URL for the prestarted worker, such as `http://127.0.0.1:8188` |
| `workflowsDir` | optional | Directory for user workflows (`<id>/workflow.json`) |
| `pollIntervalMs` | 1000 | Delay between job status checks |
| `requestTimeoutMs` | 10000 | Health check, replacement lookup and cancellation timeout. Uploads get three times this limit. |
| `objectInfoTimeoutMs` | 20000 | Worker schema lookup timeout |
| `jobTimeoutMs` | 1800000 | Job deadline including queue time |
| `disabledWorkflows` | `[]` | Workflow IDs hidden from `dvModels` (including built-ins such as `fasth3-v2`) |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

- **UI → API conversion (`src/ui-convert.ts`)**: Converts ComfyUI UI-format JSON (`{ nodes, links, definitions }`) into API-format prompt graphs using the worker's live `/object_info` schema, including V3 dynamic combos (`COMFY_DYNAMICCOMBO_V3`), autogrow inputs, `PrimitiveNode` inlining, muted/bypassed/reroute handling, and recursive subgraph flattening (`<parent>:<child>` IDs).
- **Workflow analysis & preflight (`src/analyze.ts`)**: Extracts embedded `prompt` chunks from ComfyUI PNGs, traces positive/negative prompts (`dv:*` title tags, UI-exposed inputs, and `CONDITIONING` back-tracing), classifies media loaders (`firstFrame`, `lastFrame`, `references`) via downstream slot inspection, validates installed node classes and COMBO model weights against `/object_info`, and synthesizes multi-aspect-ratio `frameSizes` (`16:9`, `9:16`, `1:1`, `4:3`, `3:4`) and `1s–10s` `numFramesByDurationSec` tables from `/object_info` grid steps and frame cadences.
- **Persistent store & dynamic sync (`src/store.ts`, `src/index.ts`)**: Saves the graph and binding together by atomic rename under `workflowsDir`, exposes authenticated `/api/dv/comfyui/*` routes for the Settings UI (`@dv/ui-comfyui`), and diffs `dvModels` registrations live on boot and on any settings/workflow update.
- **Generic execution (`src/workflow.ts`, `src/client.ts`)**: Uploads project media assets to ComfyUI's `/upload/image`, patches bound inputs and user-selected `extra` parameters, prunes unused optional reference loaders, submits `POST /prompt`, polls `/history`, and normalizes outputs (MP4 + FFmpeg last frame for video, PNG for image, PCM WAV + probed duration for audio).

-----

<a id="further-exploration"></a>
## Further Exploration

- [Maintain the ComfyUI provider](../../../docs/cookbook/providers/comfyui.md)
- [DreamVerse model catalog](../models/README.md)
- [Shot rendering and project takes](../shot-render/README.md)
- [FastH3 workflow documentation](https://docs.comfy.org/tutorials/video/minimax/minimax-h3-fastvideo)

-----

<a id="model-experience"></a>
## Model Experience

### Catalog entry and render inputs

#### What the model sees

`dv_models_list` includes each enabled workflow under `<modality>/<task>/comfyui/<id>` with its configured description. `dv_models_get` returns the synthesized duration range, aspect ratios, resolution or image pixel step, required/optional media inputs, and any user-exposed `extra` parameters. The request validator reports missing text, media mismatches, unsupported dimensions or frame counts, invalid seeds, and extra-parameter type/range/enum errors. ComfyUI validation and execution messages are surfaced in render failures.

#### Token effect

Each enabled workflow adds one bounded model description to `dv_models_list` and its geometry/extra schema to `dv_models_get` when queried. The provider adds no system-prompt section unless a workflow manifest supplies an optional `promptSkill`.

#### KV Cache effect

Catalog reads and render results append ordinary tool results to the conversation. The provider does not rewrite prior prompt content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Image and audio imports currently support `t2i` and `t2a` respectively; full multi-input tasks (`t2v`, `i2v`, `l2v`, `fl2v`, `ref2v`, `v2v`) are supported for video.
- Worker setup, custom node installation, and model weight provisioning are managed on the ComfyUI worker; missing nodes and missing COMBO weights are reported at import time.
- Dual-mode templates whose `LoadImage` node is bypassed (`mode: 4`) register only the active mode (`t2v`), and community workflows using browser-only virtual link nodes (`SetNode`/`GetNode`) require exporting API-format JSON from ComfyUI.
- The default job deadline is 30 minutes, including queue time. The WebP decoder uses the first frame delay for all frames, as produced by ComfyUI.
- Cordis owns the worker URL and disabled workflows. The provider ignores old `settings.json` files. Reapply any preferences stored only there in Settings. The store still reads `workflow.api.json` and `manifest.json` pairs until the next overwrite.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

No invariant companion is published because the shared model registry owns registration and disposal. The provider maintains no separate live index.

Unit and mocked bundle tests live in `packages/dv/comfyui/tests/`, `packages/dv/ui-comfyui/tests/`, and `packages/bundle/dv/tests/comfyui.spec.ts`. To run the live GPU smoke test against a running worker, set `DV_COMFYUI_REAL_URL` and run `pnpm exec vitest run packages/bundle/dv/tests/comfyui.spec.ts -t 'live ComfyUI worker'`.

</details>
