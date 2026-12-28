---
description: "DreamVerse 的检查器组件：dvInspector 服务及其 inspect.image（默认模型回答关于一张图片的问题）、inspect.asset（ffprobe 元数据）、inspect.verify（默认模型对照 prompt 检查渲染出的片段）和 inspect.improve_prompt（默认模型改写已验证片段的 prompt），以及它们的智能体工具。"
kind: "package-reference"
---

# @dv/inspector

[English](README.md) | 中文

## 概述

使用本包让智能体和用户查看项目素材、对照 prompt 检查渲染出的片段，而不改变项目。它向 `dvProject` 注册四个操作，它们会变成智能体工具：`inspect.image`，由默认模型回答关于一张图片的问题；`inspect.asset`，读取 ffprobe 元数据；`inspect.verify`，由默认模型对照 prompt 检查渲染出的片段；`inspect.improve_prompt`，由默认模型改写已验证片段的 prompt。前两个不写记录；后两个各写一条记录，报告里是结果。该组件没有归约函数。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在 `@dv/project`、`@dv/ffmpeg` 和 `@dv/asset-pool` 之后挂载插件。`inspect.asset` 总会注册；挂载了 `llm`、`agentDefaultModel` 和 `attachments` 时注册 `inspect.image`、`inspect.verify` 和 `inspect.improve_prompt`。

```yaml
- id: dv-inspector
  name: '@dv/inspector'
  config:
    imageInput: true
```

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `maxTokens` | `1024` | 一次 `inspect.image` 回答的输出 token 上限 |
| `imageInput` | `true` | agent 模型是否接受图片；为 `false` 时 `inspect.image` 不调用模型，以 `report.unsupported` 作答，`inspect.verify` 则失败 |
| `verifyFrames` | `8` | `inspect.verify` 给模型看片段中多少个均匀分布的帧 |
| `verifyFrameWidth` | `672` | `inspect.verify` 图中每帧的宽度（像素）；高度保持片段的宽高比 |
| `verifyFramesPerRow` | `4` | `inspect.verify` 图中每行放几帧 |
| `verifyMaxTokens` | `32768` | `inspect.verify` 每次模型回答以及 `inspect.improve_prompt` 回答的输出 token 上限，含推理 |

| 操作 | 工具 | 输入和参数 | 报告 |
| --- | --- | --- | --- |
| `inspect.image` | `dv_inspect_image` | 输入 `image`（PNG、JPEG、WebP 或 GIF），参数 `question`（默认问题询问主体、构图、光线和瑕疵） | `{question, answer, model, unsupported?}` |
| `inspect.asset` | `dv_inspect_asset` | 输入 `asset`（视频、音频或图片） | `{duration_sec, video_duration_sec, width, height, has_audio, codec}` |
| `inspect.verify` | `dv_inspect_verify` | 输入 `video`；参数 `prompt`（默认：生成该片段的渲染所用的 prompt）、参数 `fresh_checks`（默认 `false`） | `{model, prompt_record, prompt, checks_from, frames, split, review_changes, checks, audio_checks, met, not_met, unsure}`；输出 `frames`，即帧图 |
| `inspect.improve_prompt` | `dv_inspect_improve_prompt` | 参数 `verification`，一次已完成、有不符合或看不出检查项的 `inspect.verify` 调用的记录 ID | `{model, verification, prompt, changes}` |

在 `inspect.verify` 的报告中，`checks` 列出每个画面检查项及其 `verdict`（`met`、`not_met` 或 `unsure`）和 `evidence`；`audio_checks` 列出需要片段声音、帧无法回答的检查项；`split` 是模型最初拆分 prompt 得到的检查项；`review_changes` 列出复查对这些检查项的修改，每条有 `kind`（`removed`、`rewritten`、`split`、`moved_to_audio` 或 `added`）、`check`、`into` 和 `reason`；`checks_from` 是本次沿用其检查项的那次验证，否则为 null。服务方法 `inspectImage(asset, question)`、`inspectAsset(asset)` 和 `improvePrompt(verification, state)` 向其他调用方返回同样的报告。这些操作声明界面代替其工具名显示的标签：检查画面 / Inspect image、检查素材 / Inspect asset、验证片段 / Verify clip 和 优化 prompt / Improve prompt。[`@dv/ui-shot-render`](../ui-shot-render/README.zh.md) 的镜头编辑器运行后两个操作。

-----

<a id="understand-the-implementation"></a>
## 理解实现

`inspectImage` 经附件服务保存图片，与每张模型可见的图片一样，然后经 `ctx.llm.stream()` 发送一次请求，使用 `ctx.agentDefaultModel.currentSelection()` 的 provider、模型和推理强度，无系统提示词，`maxTokens`，一条用户消息包含图片和随后的问题。`imageInput` 为 `false`，或所选模型的目录条目没有声明图片输入时，不发送请求，`unsupported` 说明原因，agent 读到原因而不是一次失败的调用。`inspectAsset` 探测该素材在素材库中的文件，并以 snake_case 返回各字段。

`inspect.verify` 从参数 `prompt` 取 prompt，否则从渲染该片段的记录取：先取它报告中的 `expanded_prompt`（其中的引用写成名字），再取它的 `prompt` 参数；都没有时失败。ffmpeg 把片段中 `verifyFrames` 个均匀分布的帧拼成一张 JPEG 图，每帧宽 `verifyFrameWidth` 像素，每行 `verifyFramesPerRow` 帧。然后默认模型最多回答三次请求，每次以 `verifyMaxTokens` 为上限：

1. 拆分：只给 prompt，模型把它拆成是非题形式的画面检查项和声音检查项。
2. 复查：给 prompt 和拆出的检查项，不给图。模型删掉 prompt 没有要求的检查项，改写意思反了的检查项、让"是"表示片段做到了 prompt 的要求，拆开复合的检查项，把声音检查项移到声音列表，把关于动作的检查项改写成帧与帧之间的比较，补上漏掉的检查项，并给出每处修改的理由。
3. 判断：给帧图、每帧的时间和复查后的画面检查项，模型逐项回答。

拆分之前，操作先找最新一条已完成、检查的是同一段 prompt 文字并带有复查后检查项的 `inspect.verify` 记录；除非 `fresh_checks` 为 `true`，否则沿用那条记录的检查项、拆分结果和复查修改，只发送判断请求，并把 `checks_from` 设为最初生成这些检查项的记录，这样同一个 prompt 的每个片段都用同一套检查项判断。复查功能出现之前的报告没有可沿用的检查项。回答在 `verifyMaxTokens` 处被截断时，操作失败，错误信息写明这个上限；回答不是预期的 JSON，或判断结果数与检查项数不同时，操作也失败。

`inspect.improve_prompt` 从验证所检查的记录读取写下的 prompt（包括引用），否则从验证自己的 `prompt` 参数读取，并把 prompt 连同不符合或看不出的检查项及其依据发给模型。模型返回新的 prompt 和修改列表；新 prompt 加入了原 prompt 没有的引用，或验证发现所有检查项都符合时，操作失败。不渲染任何东西。

| 文件 | 内容 |
| --- | --- |
| [`src/index.ts`](src/index.ts) | `dvInspector`：四个操作及其服务方法 |

-----

<a id="further-exploration"></a>
## 进一步探索

- [`@dv/project`](../project/README.zh.md)：操作、只读运行和智能体工具。
- [`@dv/ffmpeg`](../ffmpeg/README.zh.md)：`probe` 和 `inspect.verify` 的帧图。
- [`@dv/ui-shot-render`](../ui-shot-render/README.zh.md)：镜头编辑器的验证和 prompt 历史。
- [`@dv/asset-pool`](../asset-pool/README.zh.md)：本组件读取的素材文件。
- [`COMPONENT-TEMPLATE.md`](../COMPONENT-TEMPLATE.md)：本包是组件的参考布局。

-----

<a id="model-experience"></a>
## 模型体验

### 工具定义

#### 模型看到什么

四个工具，格式与 `@dv/project` 给每个操作工具的一样。`dv_inspect_image` 和 `dv_inspect_asset` 的描述都以 "A read that writes no record." 结尾，也都不接受 `supersedes` 和 `based_on`。`dv_inspect_image` 查看输入 `image` 并回答参数 `question`（默认："Describe this image: the subject, the framing, the lighting, and anything that looks wrong."）；它的描述告诉智能体，要看视频就先用 `dv_asset_grab_still` 截一张静帧。`dv_inspect_asset` 读取输入 `asset` 的时长、画面尺寸、编码和是否有音频。`dv_inspect_verify` 对照 prompt 检查输入 `video`，并说明之后检查同一个 prompt 会沿用之前的检查项；它接受 `prompt` 和 `fresh_checks`。`dv_inspect_improve_prompt` 接受 `verification`，即一次 `dv_inspect_verify` 调用的记录 ID，并说明它不渲染任何东西。只有挂载了 `llm`、`agentDefaultModel` 和 `attachments` 时，才列出 `dv_inspect_image`、`dv_inspect_verify` 和 `dv_inspect_improve_prompt`。

#### Token 影响

四个定义约 700 个 token，插件挂载期间固定不变；`@dv/project` 的共享参数让每个定义多约 200 个 token。

#### KV Cache 影响

这些定义位于每次智能体请求中固定的工具部分；挂载或移除插件，或 `dv_inspect_image` 需要的模型服务，会改变工具列表，使缓存前缀从工具部分起失效。

### 工具结果

#### 模型看到什么

一次调用返回一个文本块：`done: dv_inspect_image answered`（或 `dv_inspect_asset`）、参数，以及报告：图片的报告是 `question`、`answer` 和 `model`，默认模型不接受图片时以 `unsupported` 代替回答；素材的报告是 `duration_sec`、`video_duration_sec`、`width`、`height`、`has_audio` 和 `codec`；`dv_inspect_verify` 返回验证报告；`dv_inspect_improve_prompt` 返回新 prompt 及其修改。

#### Token 影响

每次调用约 60 个 token，再加上回答，回答以 `maxTokens` 设置为上限（默认 1024）。`dv_inspect_verify` 的结果随 prompt 变长：拆分结果、复查修改以及带依据的判断，每个检查项约 40 个 token，因此 35 个检查项的 prompt 约 3,000 个 token。`dv_inspect_improve_prompt` 的结果大约是 prompt 的长度加上修改列表。

#### KV Cache 影响

结果在调用之后追加到对话中；已缓存的前缀保持不变。

### 图片提问请求

#### 模型看到什么

`dv_inspect_image` 向智能体的默认模型发送一条用户消息，图片作为附件、问题作为文本，不带系统提示词和工具，并把回复的文本放进报告。

#### Token 影响

图片按模型对一张图片的计费计算，问题几十个 token，回答至多 `maxTokens`。模型不接受图片输入或设置了 `imageInput: false` 时，不发送请求。

#### KV Cache 影响

这是智能体对话之外的独立请求；它不触及智能体的缓存前缀。

### 验证请求

#### 模型看到什么

`dv_inspect_verify` 向智能体的默认模型发送最多三次独立请求，每次一条用户消息，不带系统提示词和工具：拆分指令加 prompt；复查指令加 prompt 以及编号的画面检查项和声音检查项；帧图作为附件，加每帧的时间和编号的复查后画面检查项。每次都要求只回答 JSON。沿用之前检查项的调用只发送最后一次请求。

#### Token 影响

在约 35 个检查项的 prompt 上用推理模型实测：拆分约 3,000 到 4,000 个 token，复查约 13,000 个 token，其中约 12,000 个是推理，判断是帧图加上每个检查项约 40 个 token。一次完整验证约 80 秒，沿用检查项的验证约 20 秒。

#### KV Cache 影响

这些是智能体对话之外的独立请求；它们不触及智能体的缓存前缀。

### prompt 改写请求

#### 模型看到什么

`dv_inspect_improve_prompt` 发送一条用户消息，不带系统提示词和工具：改写指令、prompt，以及不符合或看不出的检查项及其依据。它要求以 JSON 返回新 prompt 和修改列表。

#### Token 影响

输入是 prompt 和没通过的检查项，输出是新 prompt 和修改，含推理至多 `verifyMaxTokens`。

#### KV Cache 影响

这是智能体对话之外的独立请求；它不触及智能体的缓存前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **每次调用一张图片**：`inspect.image` 接受一张图片和一个问题；回答受 `maxTokens` 限制。
- **视频不直接给模型看**：要看视频，智能体先用 `dv_asset_grab_still` 截取它的一张静帧；`inspect.verify` 给模型看的是一张由均匀分布的帧拼成的图，所以看不到帧与帧之间发生的事。
- **不检查声音**：`inspect.verify` 列出关于声音的检查项，但不回答。
- **两次运行的判断可能不同**：沿用同一个 prompt 的检查项能让问题保持一致，但同一个片段验证两次，模型仍可能对某个检查项给出不同的回答，而且容易顺着检查项的问法回答。
- **沿用只匹配完全相同的 prompt 文字**：差一个字符的 prompt 会生成自己的检查项。
