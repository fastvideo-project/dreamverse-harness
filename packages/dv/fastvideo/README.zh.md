---
description: "DreamVerse 面向本地 FastVideo 服务器上视频模型的 provider 插件 fastvideo：把配置的模型 fasth3 按任务 ref2v（FastH3 Ref2VA）和 t2v（FastH3 8-Step V2）各注册一个 dvModels 模型目录条目，并附带每个条目的输入与额外参数 schema、请求校验和提示词 skill。它的 audioModels 配置为任务 t2a 注册 stable-audio-open-1.0（Stable Audio Open 1.0）。"
kind: "package-reference"
---

# @dv/fastvideo

[English](README.md) | 中文

## 概述

使用本包以本地 FastVideo 服务器上的模型渲染镜头和声音。函数插件 `dv-fastvideo` 是 [`@dv/models`](../models/README.zh.md) 模型目录的 provider `fastvideo`：配置为哪个模型和任务指定了服务器，它就为其注册一个目录条目。它的 `models` 配置为任务 `ref2v`（FastH3 Ref2VA：提示词、参考图片、视频和音频，以及可选的首帧）和任务 `t2v`（FastH3 8-Step V2：只有提示词）提供 `fasth3`（以 FastH3 形式提供的 MiniMax H3）。它的 `audioModels` 配置为任务 `t2a` 提供 `stable-audio-open-1.0`（Stable Audio Open 1.0）。它为每个条目注册提示词 skill。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在 `@dv/models`、`@dv/asset-pool` 和 `@dv/ffmpeg` 之后挂载本插件，每个模型的每个任务配一个服务器。DreamVerse bundle 把它声明为禁用的行 `dv-fastvideo`，每个任务写明一个服务器及其模型事实，例如：

```yaml
- id: dv-fastvideo
  name: '@dv/fastvideo'
  config:
    models:
      fasth3:
        ref2v:
          baseUrl: http://127.0.0.1:8029
          modelFacts:
            modelId: fasth3
            frameSizes: { '16:9': { 768p: [1344, 768] }, '9:16': { 768p: [768, 1344] }, '1:1': { 768p: [768, 768] } }
            numFramesByDurationSec: { 5: 124, 6: 158, 7: 175, 8: 192, 9: 226, 10: 243, 11: 277, 12: 294, 13: 328, 14: 345, 15: 362 }
            maxReferences: 12
            referenceMediaTypes: { image: { maxCount: 9 }, video: { maxCount: 3 }, audio: { maxCount: 3 } }
```

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `models` | 必填 | 要注册的模型（按模型名），以及每个模型要为哪些任务提供（按任务 ID）；未列出的模型或任务不会注册 |
| `models.<model>.<task>.baseUrl` | 必填 | 为该任务渲染该模型的 FastVideo 服务器的 HTTP 基础 URL，如 `http://127.0.0.1:8029` |
| `models.<model>.<task>.modelFacts` | 必填 | 该服务器所服务模型的事实，见[生成客户端](../fastvideo-generation-client/README.zh.md#minimal-configuration) |
| `audioModels` | `{}` | 要注册的音频模型（按模型名）；未列出的模型不会注册 |
| `audioModels.<model>.baseUrl` | 必填 | 服务该模型的 FastVideo 服务器的 HTTP 基础 URL，如 `http://127.0.0.1:8033` |
| `audioModels.<model>.modelId` | 必填 | 服务器在 `GET /v1/model_info` 中报告为 `served_model_name` 的别名，如 `stable-audio` |

`models` 列出 `fasth3` 以外的模型、模型不提供的任务（`fasth3`：`ref2v`、`t2v`）、没有任何任务的模型，或不一致的模型事实时，加载失败。本插件挂载期间，模型目录为每个配置的任务持有一个 provider 为 `fastvideo`、模型为 `fasth3` 的条目，如 `video/ref2v/fastvideo/fasth3`。同时挂载 DSH skill 注册表（`@deepseek-ai/dsh-skill`），智能体才能加载提示词 skill。

`audioModels` 列出 `stable-audio-open-1.0` 以外的模型时，同样加载失败。它的服务器用检查点 `FastVideo/stable-audio-open-1.0-Diffusers` 运行 FastVideo 的 `examples/serving/openai_stable_audio.yaml`，权重采用 Stability AI Community License。配置它期间，模型目录持有 `audio/t2a/fastvideo/stable-audio-open-1.0`，`@dv/audio-generate` 随之加入工具 `dv_audio_generate`。没有视频服务器的部署设置 `models: {}`。

Pika H3 Flex 以 `pika-h3-flex` 注册 `t2v`、`i2v`、`l2v`、`fl2v` 和 `ref2v`。端点任务传递原生任务选择器以及有序的首尾图像。模型事实配置必须为两个端点预留足够图像位置；Ref2VA 使用参考管线。尾帧提取复用共享 `dvFfmpeg` 服务。

-----

<a id="understand-the-implementation"></a>
## 理解实现

`src/index.ts` 中的表 `SERVED` 把本插件能提供的每个模型映射到该模型自己的文件声明的任务，例如 `src/fasth3.ts` 中的 `FASTH3`：每个任务的条目描述（模型的长处和短处）、接受的输入、额外参数 schema、参考标签和提示词 skill。`fasth3` 在任务 `ref2v` 下接受至少一个媒体类型为 `image`、`video` 或 `audio` 的 `reference` 资产和一个可选的、媒体类型为 `image` 的 `first_frame`，在任务 `t2v` 下不接受任何输入；两个任务都没有额外参数。任务 `ref2v` 的服务器提供 FastH3 Ref2VA，任务 `t2v` 的服务器提供 FastH3 8-Step V2（`FastVideo/FastVideo-FastH3-8-Step-V2`）。本插件为每个配置的任务注册一个条目，模态为 `video`，带该任务、provider `fastvideo` 和模型名，并在隔离的 `dvFastvideoGeneration` 作用域中创建一个 `@dv/fastvideo-generation-client` 的客户端，所以宿主不会多出 `dvFastvideoGeneration` 服务。`facts()` 用 `GET /v1/model_info` 检查服务器服务的是配置的 `modelFacts.modelId`，并报告配置的模型 ID、宽高比、分辨率、画面尺寸、时长范围和帧数。输入上限来自配置的 `maxReferences` 和每种媒体类型的 `maxCount`。服务器把首帧算作一个参考，所以在任务 `ref2v` 下，`reference` 输入的总数比服务器的总数少一，图片数比服务器的图片数少一（`first_frame` 接受的每种媒体类型都少一），`first_frame` 最多一个资产，服务器未列出的已声明媒体类型上限为 0；任务 `t2v` 没有输入。`schema()` 根据同一份事实报告 agent 需要的时长范围（带 `min` 和 `max` 的 `duration_sec`）、`aspect_ratios` 和 `resolutions`，以及每个已声明输入的 `min`、总数 `max`、媒体类型及每种类型的 `max`，再加上额外参数 schema；对于一台支持 12 个参考、9 张图片、3 个视频和 3 个音频文件的服务器，任务 `ref2v` 的 `inputs` 和 `extra` 是 `{"inputs": {"reference": {"min": 1, "max": 11, "media_types": {"image": {"max": 8}, "video": {"max": 3}, "audio": {"max": 3}}}, "first_frame": {"min": 0, "max": 1, "media_types": {"image": {}}}}, "extra": {}}`。`validateGenerationRequest(request)` 按该任务声明的输入和它自己服务器的上限检查请求：拒绝放在该任务未声明的输入里的素材、少于输入 `min` 的素材、媒体类型（用 `dvAssetPool.mediaType` 读取）不在输入声明内的素材，以及某个输入的素材总数或某一媒体类型的数量超过上限的情况。随后检查 `extra`：该任务不接受的参数名用一句列出该任务额外参数的话拒绝，已知参数名的值用 `@deepseek-ai/dsh-tools` 的 `validateArgs` 按其 schema 检查。声明了 `modelProblems` 的任务还按模型自己的规则检查请求：在任务 `ref2v` 下，`fasth3` 拒绝有首帧、但提示词没有以 `dv:input/first_frame` 引用首帧的请求，因为只有提示词写明时，H3 才把一张图当作首帧；也拒绝参考和首帧全是音频的请求，因为 FastVideo 要求音频参考至少搭配一个图片或视频参考。设置 `discoverOutputCapabilities: true` 且该任务的服务器发布了这些信息时，如果服务器的 `tasks` 不包含条目发送的原生任务（任务的 `nativeTask`、配置的 `task`，或与 harness 任务对应的 `t2va`、`i2va`、`l2va`、`fl2va`、`ref2va`；比较时两边都按服务器读取任务的方式处理：转为小写，并把 `t2v` 视为 `t2va`、`i2v` 视为 `i2va`），或者包括首尾帧在内的媒体超过 Ref2VA 服务器的 `reference_limits`，请求也会被拒绝；此时 `schema()` 还会以 `server_tasks` 列出服务器的任务。每个问题一句话。`render(request, signal)` 按每个输入资产 ID 从 `dvAssetPool` 读取 MIME 类型和字节，向该任务的服务器发送一个 `POST /v1/videos/sync`，参考按输入顺序在前，首帧在后，每个都作为 base64 `data:` URL 放在其媒体类型的列表中。服务器以完整 MP4 回答；`render` 用 `dvFfmpeg` 读取其最后一帧，并产出 `last_frame`、`video_start`、`chunk` 和 `done`。它传递 `signal` 以取消 HTTP 请求，中止时以 `signal.reason` 拒绝，中止发生在 ffmpeg 读取最后一帧期间时也是如此。发送提示词之前，`render` 把每个参考的引用（`@[<label>](dv:asset/<AssetId>)`，用 `@dv/project` 的 `parsePromptCitations` 读取）和首帧的引用（`dv:input/first_frame`）换成所服务模型给这个媒体的标签。`SERVED` 中该任务的 `assignReferenceLabels` 按服务器读取的顺序（生成客户端的 `backendOrder`：先图片，再视频，最后音频，每种按输入顺序，首帧在参考图片之后）接收请求的媒体及其媒体类型和是否有声音，为每个媒体返回一个标签，模型不命名的媒体返回 null。`assignFasth3ReferenceLabels` 把第 k 张图片标为 `<Picture k>`，把第 k 个视频标为 `<Video k>`，给每个音频文件一个 `<Audio N>`，所以首帧是参考图片之后的那张图片。MiniMax H3 还会给带声音的视频一个 `<Audio N>`，和音频文件在同一个序列里；服务器先读所有视频再读所有音频文件，所以每个带声音的视频占用一个排在所有音频文件之前的音频编号。媒体中有音频文件时，`render` 用 `dvAssetPool.hasAudio` 读取每个参考视频有没有声音。没有标签的引用换成引用自己的标签。每个条目通过 `ctx.effect` 注册，并以 `promptSkill` 携带其任务的提示词 skill，skill 文件的文本作为 `content`。条目存在且 skill 注册表挂载期间，模型目录注册该 skill，所以插件或注册表移除时 skill 消失。

`src/audio.ts` 中的表 `AUDIO_MODELS` 把每个音频模型映射到它的条目描述、最长片段、额外参数 schema 和提示词 skill。FastVideo 不发布音频限制，所以 `stable-audio-open-1.0` 的最长片段 47 秒来自模型的窗口：44.1 kHz 下 2,097,152 个采样。`facts()` 和 `schema()` 每次调用都读取 `GET /v1/model_info`，`served_model_name` 不是配置的 `modelId`、服务器回答 HTTP 错误或无法连接时拒绝。`schema()` 报告 `{"duration_sec": {"max": 47}, "extra": ...}`，参数为 `duration_sec`（必填）、`negative_prompt`、`num_inference_steps` 和 `guidance_scale`。`validateGenerationRequest(request)` 不读取服务器，每个问题返回一句话：模型不接受的 `extra` 名称、不符合 schema 的值、缺少 `duration_sec`，以及超出 FastVideo 请求校验所接受范围的值：`duration_sec` 不在大于 0 到 47 秒之间、`num_inference_steps` 不在 1 到 200 之间、`guidance_scale` 不在 0 到 20 之间。`render(request, signal)` 通过生成客户端的 `fetchUntimed` 发送一次 `POST /v1/videos/sync`，带其余 `extra` 值、`model`、`prompt`、`seed`、`audio_start_in_s: 0` 和设为 `duration_sec` 的 `audio_end_in_s`，因为服务器生成完整个片段后才发送响应头。回答不是 `audio/wav`、不是 WAV 文件或不含采样时失败；它用 `@dv/ffmpeg` 的 `wavDurationSec` 从 WAV 头读取时长，中止时以 signal 的 reason 拒绝。

| 文件 | 内容 |
| --- | --- |
| [`src/index.ts`](src/index.ts) | `name`、`inject`、`Config`、`apply`、表 `SERVED`、配置检查和单个模型与任务的目录条目 |
| [`src/types.ts`](src/types.ts) | `ServedTask`（一个被服务模型在一个任务下接受的内容），以及它用到的输入类型 |
| [`src/reference-labels.ts`](src/reference-labels.ts) | `AssignReferenceLabels`（为参考分配模型标签的函数类型），以及把每个参考引用换成其标签的 `modelPrompt` |
| [`src/fasth3.ts`](src/fasth3.ts) | `FASTH3`（本插件为 MiniMax H3 提供的任务），以及 `assignFasth3ReferenceLabels`：分配 MiniMax H3 的参考标签 |
| [`src/audio.ts`](src/audio.ts) | `AUDIO_MODELS`（本插件能提供的音频模型）和 `audioEntry`（单个音频模型及其服务器的 `t2a` 目录条目） |
| [`skills/fasth3-reference-prompting.md`](skills/fasth3-reference-prompting.md) | `fasth3` 在任务 `ref2v` 下的 skill 正文：DreamVerse 对接说明，后接原样复制的 MiniMax-H3 官方全参考提示词指南 |
| [`skills/fasth3-text-prompting.md`](skills/fasth3-text-prompting.md) | `fasth3` 在任务 `t2v` 下的 skill 正文：DreamVerse 对接说明，后接原样复制的 MiniMax-H3 官方提示词指南（T2VA / I2VA / FL2VA / L2VA） |
| [`src/pan2.ts`](src/pan2.ts) | `PAN2` 与 `FASTPAN2`：插件为 PAN 2 和 FastPAN2 提供的任务：`t2v` 与首帧 `i2v` |
| [`skills/pan2-prompting.md`](skills/pan2-prompting.md) | `pan2` 与 `fastpan2` 在任务 `t2v` 和 `i2v` 下的 skill 正文：PAN 2 的单行 JSON 字幕格式、镜头标签与主体 ID、首帧规则、导演规则和 5 秒模板 |
| [`skills/stable-audio-open-prompting.md`](skills/stable-audio-open-prompting.md) | `stable-audio-open-1.0` 在任务 `t2a` 下的 skill 正文：如何描述音效、环境声或音乐片段，以及它的时长和种子 |
| [`tests/fastvideo.spec.ts`](tests/fastvideo.spec.ts) | 用 Loader 组装 skill 注册表、Project、ffmpeg、资产池、模型目录和本插件，对接假的 FastVideo HTTP 服务器；一个可选测试对 `DV_FASTVIDEO_TEST_URL` 指定、服务别名由 `DV_FASTVIDEO_TEST_MODEL` 给出的服务器做真实渲染 |
| [`tests/audio.spec.ts`](tests/audio.spec.ts) | 用 Loader 组装 skill 与工具注册表、Project、ffmpeg、资产池、模型目录和 `@dv/audio-generate`，对接运行 Stable Audio 工作负载的假 FastVideo 服务器；一个可选测试对接 `DV_FASTVIDEO_AUDIO_TEST_URL` 指定的服务器，其服务别名由 `DV_FASTVIDEO_AUDIO_TEST_MODEL` 指定 |

-----

<a id="further-exploration"></a>
## 进一步探索

- [`@dv/models`](../models/README.zh.md)：本插件注册进的模型目录。
- [`@dv/shot-render`](../shot-render/README.zh.md)：consumer，提供工具 `dv_shot_render`。
- [`@dv/audio-generate`](../audio-generate/README.zh.md)：`t2a` 条目的 consumer，提供工具 `dv_audio_generate`。
- [`@dv/fastvideo-generation-client`](../fastvideo-generation-client/README.zh.md)：FastVideo `POST /v1/videos/sync` 客户端。
- [`dsh-tool-skill`](../../skill/tool-skill/README.zh.md)：智能体如何看到 skill 目录并加载 skill。

-----

Pika H3 Flex 以 `pika-h3-flex` 注册 `t2v`、`i2v`、`l2v`、`fl2v` 和 `ref2v`。端点任务传递原生任务选择器以及有序的首尾图像。模型事实配置必须为两个端点预留足够图像位置；Ref2VA 使用参考管线。尾帧提取复用共享 `dvFfmpeg` 服务。

Open-H3-Regenerate-2K 以 `open-h3-regenerate-2k` 注册 `v2v`：输入一个草稿视频，输出以 2560x1440 重新生成的同一片段，由运行 2K 管线的 FastVideo 服务渲染（通常是起草设备旁的第二块 GPU 或第二台 DGX Spark）。草稿是唯一的 `reference` 输入，作为视频参考发送；提示词沿用草稿自己的提示词，不引用任何素材。其模型事实配置单一的 `1440p` 帧尺寸、该模型自身的时长与帧数（`numFramesByDurationSec`）和一个视频参考。

PAN 2 及其 8 步蒸馏版 FastPAN2 分别以 `pan2` 和 `fastpan2` 注册 `t2v`（仅凭提示词生成视频）和 `i2v`（从一张 `first_frame` 图片开始的视频），共用提示词 skill `pan2-prompting`。`models` 中不是已服务模型名的键，按其服务器 `modelFacts.modelId` 指定的模型提供服务，因此同一模型可以用多个别名运行，例如两台服务实例分别用 `fastpan2-a` 和 `fastpan2-b`；每个别名都是独立的目录条目。

<a id="model-experience"></a>
## 模型体验

### 任务 ref2v 的提示词 skill

#### 模型看到什么

skill 注册表挂载且 `fasth3` 配置了任务 `ref2v` 期间，`dsh-tool-skill` 渲染的 skill 目录列出下面的目录条目。智能体用 `fasth3-reference-prompting` 调用 `skill` 工具时，工具结果带有 `skills/fasth3-reference-prompting.md`：一段面向模型 `fasth3`、任务 `ref2v` 的镜头的 DreamVerse 对接说明（一个 DreamVerse 镜头就是一个目标视频；六个改写部分组成 `prompt`；模型先图片、再视频、最后音频文件，每种按参考顺序分类型编号 `<Picture N>`、`<Video N>` 和 `<Audio N>`；参考图片、视频和音频文件以 `@[<label>](dv:asset/<AssetId>)` 引用，插件把它换成对应的 `<Picture N>`、`<Video N>` 或 `<Audio N>`；每个带声音的视频额外占一个 `<Audio N>`，首帧以 `@[first frame](dv:input/first_frame)` 引用，插件把它换成下一个 `<Picture N>`；参考视频和音频最多使用到镜头时长；至少一个参考；最多 8 张图片加首帧、3 个视频、3 个音频文件和 11 个参考；`duration_sec` 为 5 到 15），后接原样复制的 MiniMax-H3 官方全参考提示词指南 `VIDEO_PROMPT_WRITING_GUIDE_ref_en.md`。用户不能用 `/fasth3-reference-prompting` 调用该 skill；只有智能体加载它。模型目录报告 `hosting: self-hosted`。

##### 目录条目

```markdown
- `fasth3-reference-prompting`: Model limits and prompt rules for model fasth3 for task ref2v: reference images, videos and audio, how the prompt names them, and how a shot continues the previous one.
```

#### Token 影响

该条目和 skill 注册表挂载期间，目录中约 40 个 token；智能体每次加载该 skill 约 6,300 个 token。

#### KV Cache 影响

挂载或移除本插件会改变 skill 列表，`dsh-tool-skill` 会追加一份替换目录；加载的 skill 正文作为工具结果追加。两者都不改变它们之前的缓存前缀。

### 任务 t2v 的提示词 skill

#### 模型看到什么

skill 注册表挂载且 `fasth3` 配置了任务 `t2v` 期间，skill 目录列出下面的目录条目。智能体用 `fasth3-text-prompting` 调用 `skill` 工具时，工具结果带有 `skills/fasth3-text-prompting.md`：一段面向模型 `fasth3`、任务 `t2v` 的镜头的 DreamVerse 对接说明（使用指南的 T2VA 模式，所以提示词直接从三个字段 `integrated_multimodal_description`、`overall_soundscape` 和 `non_diegetic_music` 开始；一个 DreamVerse 镜头就是一个目标视频；一切都用文字描述，必须保持同一张脸时使用任务 `ref2v`；`duration_sec` 为 5 到 15），后接原样复制的 MiniMax-H3 官方提示词指南 `VIDEO_PROMPT_WRITING_GUIDE_base_en.md`。用户不能用 `/fasth3-text-prompting` 调用该 skill；只有智能体加载它。

##### 目录条目

```markdown
- `fasth3-text-prompting`: Model limits and prompt rules for model fasth3 for task t2v: the three prompt fields, shot changes, camera motion, speakers and dialogue, sound and music.
```

#### Token 影响

该条目和 skill 注册表挂载期间，目录中约 40 个 token；智能体每次加载该 skill 约 4,200 个 token。

#### KV Cache 影响

挂载或移除本插件会改变 skill 列表，`dsh-tool-skill` 会追加一份替换目录；加载的 skill 正文作为工具结果追加。两者都不改变它们之前的缓存前缀。

### 模型 pan2 与 fastpan2 的提示词 skill

#### 模型看到什么

skill 注册表挂载且 `pan2` 或 `fastpan2` 配置了任务 `t2v` 或 `i2v` 期间，skill 目录列出下面的目录条目。智能体用 `pan2-prompting` 调用 `skill` 工具时，工具结果带有 `skills/pan2-prompting.md`：按顺序包含七个键的 PAN 2 单行 JSON 字幕、带镜头标签与 `<|SubjectN|>` 动作的分时事件、首帧规则、token 预算、单镜头导演规则、安全审查说明和 5 秒模板。目录条目的描述也写明了该格式，因此列出模型的智能体在加载 skill 之前就能看到。

##### 目录条目

```markdown
- `pan2-prompting`: Required prompt format for models pan2 and fastpan2 (PAN 2 structured JSON captions), tasks t2v and i2v: the seven keys, timed events, camera tags, subject IDs, first-frame rules, budget, directing rules and a template.
```

#### Token 影响

目录条目挂载且 skill 注册表挂载期间，目录中约 40 个 token；智能体每次加载该 skill 时约 1,300 个 token。

#### KV Cache 影响

挂载或移除本插件会改变 skill 列表，`dsh-tool-skill` 会追加一份替换目录；加载的 skill 正文作为工具结果追加。两者都不改变它们之前的缓存前缀。

### 目录条目和渲染事实

#### 模型看到什么

`@dv/models` 的 `dv_models_list` 结果列出每个配置的条目，带它的键（模态 `video`、任务、provider `fastvideo`、模型 `fasth3`）和描述：任务 `ref2v` 的描述为 "MiniMax H3 served as FastH3 Ref2VA: video with sound, dialogue and music written in the prompt, from reference images, videos and audio and an optional first frame. Keeps a face, place or style the same across shots through the references, and continues a shot from the previous shot's last still. Needs at least one reference."；任务 `t2v` 的描述为 "MiniMax H3 served as FastH3 8-Step V2: video with sound, dialogue and music written in the prompt, from the prompt alone. A subject keeps its look only as far as the same words describe it, and no shot starts from an earlier shot's last still; a face that must stay the same needs fasth3 for task ref2v."。本插件根据每台服务器的配置事实生成的 schema 出现在 `dv_models_get` 的结果中：允许的时长、宽高比和分辨率，以及任务 `ref2v` 下每种媒体类型的输入数量。每台服务器的配置事实出现在 `dv_shot_render` 的结果和拒绝文本中：服务器的模型 ID（`model_id`）、画面尺寸和帧数、允许的宽高比、分辨率和时长。

#### Token 影响

`dv_models_list` 结果中每个条目的描述约 60 个 token，`dv_models_get` 结果中 `ref2v` 的 schema 约 80 个 token。`validateGenerationRequest` 拒绝某个请求时，`dv_shot_render` 的拒绝文本带有本包写出的问题句子，每句约 15 到 25 个 token，例如 "Its reference input needs at least 1 of type image, video, audio; this shot has 0." 或 "fasth3 has no extra parameter `cfg` for task ref2v; its extra parameters: none."；其余结果和拒绝文本由 `@dv/models` 和 `@dv/shot-render` 写出。

#### KV Cache 影响

条目只通过追加到会话的工具结果到达模型，所以挂载或移除本插件除上文所述的 skill 目录变化外，不改变缓存前缀。

### 任务 t2a 的提示词 skill 和目录条目

#### 模型看到什么

skill 注册表挂载且配置了 `stable-audio-open-1.0` 期间，skill 目录列出下面的目录条目。智能体用 `stable-audio-open-prompting` 调用 `skill` 工具时，工具结果带有 `skills/stable-audio-open-prompting.md`：用英文把音效、环境声或音乐片段的特征写成逗号分隔的列表；用 `no vocals`、`no music` 或 `extra.negative_prompt` 排除人声或音乐；把 `extra.duration_sec` 设为一个或几个镜头的长度；沿用某个 take 的种子来变化它，但不承诺其余部分不变；智能体听不到 take，所以按请求的内容描述它。`dv_models_list` 列出该条目，描述为 "Stable Audio Open 1.0: sound effects, ambience, field recordings and instrumental music from an English description of the sound, in 44.1 kHz stereo. Better at sound effects and ambience than at music. It cannot speak or sing; use a speech model for voices. It takes a seed: the same prompt, seed and extra give the same clip."。`dv_audio_generate` 的拒绝带有本包的问题句子，如 "Set extra.duration_sec to the clip length in seconds, above 0 and at most 47." 或 "extra.\"duration_sec\" must be above 0 and at most 47; split a longer sound into several clips."。模型目录报告 `hosting: self-hosted`。

##### 目录条目

```markdown
- `stable-audio-open-prompting`: Prompt rules for model stable-audio-open-1.0 for task t2a: how to describe a sound effect, an ambience or a music cue, and how to choose its length.
```

#### Token 影响

条目和 skill 注册表挂载期间 skill 目录中约 35 个 token，智能体每次加载该 skill 约 550 个 token，`dv_models_list` 结果中的描述约 70 个 token，`dv_models_get` 结果中的 schema 约 160 个 token。

#### KV Cache 影响

挂载或移除该条目会改变 skill 列表，`dsh-tool-skill` 追加一份替换目录；skill 正文、描述和 schema 作为工具结果追加。两者都不改变它们之前的缓存前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **skill 中的固定限制**：`skills/fasth3-reference-prompting.md` 写明 5 到 15 秒和参考数量上限，`skills/fasth3-text-prompting.md` 写明 5 到 15 秒，而 `facts` 和 `schema` 读取配置的限制；服务器配置了不同的限制时，skill 会与 `dv_models_get` 和 `dv_shot_render` 的拒绝文本不一致。
- **参考宽高比**：`RenderModelFacts` 没有对应字段，所以模型事实没有参考宽高比上限，镜头渲染把参考素材发给服务器前不检查宽高比。
- **任务 t2v 不保持身份**：在任务 `t2v` 下模型只看到提示词，所以主体只有在相同文字描述的范围内保持外观，镜头也不能从较早镜头的最后静帧开始；必须保持同一张脸或接续另一个镜头时，需要任务 `ref2v`。
- **可提供的模型固定在代码中**：`src/index.ts` 中的 `SERVED` 列出本插件能提供的模型和任务；另一个 FastVideo 模型，或为其他任务提供的 `fasth3`，需要在那里加条目并配上提示词 skill，仅改配置不够。
- **音频条目不走硬件路由**：`useHardware` 只路由视频条目；音频条目总在配置的 `baseUrl` 上渲染。
