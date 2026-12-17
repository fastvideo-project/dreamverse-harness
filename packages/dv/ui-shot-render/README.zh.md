---
description: "DreamVerse 镜头渲染的浏览器半边：画布上 shot.render 的镜头节点及其卡片、编辑器和重试动作，一次 dv_shot_render 调用在对话里的卡片，以及 shot.render 记录的历史行，用 defineGenerationUi 声明，还有节点编辑器输入框中 shot.render 的参数栏，以及镜头编辑器的验证区和 prompt 历史。"
kind: "package-reference"
---

# @dv/ui-shot-render

[English](README.md) | 中文

## 概述

使用本包在 DreamVerse 画布和历史面板中显示镜头渲染操作 `shot.render` 的镜头，并把它的智能体工具 `dv_shot_render` 的调用显示为对话卡片。本包是 [`@dv/ui-generation`](../ui-generation/README.zh.md) 的一个 `defineGenerationUi` 声明加一个参数栏：套件提供镜头卡片和编辑器、重试 / Retry 动作、对话卡片和历史行；声明提供标签 镜头 / Shot、状态文字，以及版本的预览静帧；参数栏提供编辑器的标签和文字；编辑器附加区加上片段的验证和 prompt 历史。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在叠了 `dsh-web-app`（提供对话和 UI 插槽）、`@dv/api`（提供 `GET /api/dv/operations` 和 `GET /api/dv/tasks`）以及拥有本包所填界面的 UI 核心的 profile 里挂载插件：`@dv/ui-canvas`（`dvCanvas` 注册表和 `dv.canvas.card`、`dv.canvas.editor` 插槽）、`@dv/ui-history`（`dvHistory`）、`@dv/ui-media`（绘制每个素材的 `dv.media` 组件工厂）和 `@dv/ui-composer`（`dvComposer` 和节点编辑器绘制的 `dv.prompt` 输入框）。每项注册都通过 `ctx.inject` 等待它的服务，所以缺少其中某个包的 profile 只少了那一个界面。先用 `pnpm run build` 构建浏览器 bundle（写出 `lib/client.js`）。

```yaml
- id: dv-ui-shot-render
  name: '@dv/ui-shot-render'
```

Host 半边不注册任何东西。浏览器半边注册下列条目，全部通过 `defineGenerationUi` 注册。镜头节点是 [`@dv/canvas`](../canvas/README.zh.md) 节点列表中 kind 为 `shot` 的节点，由 `@dv/shot-render` 从 `shot.render` 记录产生；每个版本是一条 `shot.render` 记录，它的产出是视频和视频的最后一帧静帧（`video`、`last_still`）。

| 注册 | 值 |
| --- | --- |
| `dvCanvas.nodeTypes` | 节点类型 `shot`（键为 `shot`，即 `@dv/shot-render` 注册的 kind），标签 镜头 / Shot，颜色 `var(--dv-node-3)`。最新版本运行时节点显示 渲染中… / Rendering…；最新版本失败的节点显示 生成失败 / Render failed |
| `dvCanvas.actions` | `@dv/ui-shot-render:shot:retry`，最新版本失败的节点上的 重试 / Retry：用该版本的输入和参数重新运行它的操作，`based_on` 设为该版本，所以新版本加入该节点 |
| `dv.canvas.card` 键 `shot` | 最新版本的最后一帧静帧（它的图片产出），没有时用它的第一个产出，经 `dv.media` 以用途 `card` 画在 16:9 的画框里 |
| `dv.canvas.editor` 键 `shot` | `@dv/ui-generation` 的节点编辑器，显示编辑器版本条选中的版本：经 `dv.media` 以用途 `loop` 播放的视频（静帧作封面）、模型和生成任务，该版本调用上 `@dv/ui-composer` 的 `dv.prompt` 输入框，带本包的参数栏，以及声明的 `editorSection`：先是验证区，然后是 prompt 历史 |
| `dvComposer.paramBars` 键 `shot.render` | `src/client/param-bar.ts` 的 `shotRenderBar`，即声明的 `bar`，套件在 `@dv/ui-composer` 已加载时注册它。在所选视频模型的 `schema()` 下，它的标签是基于 `aspect_ratios` 的 画幅 / Aspect ratio、基于 `resolutions` 的 清晰度 / Resolution，以及基于 `duration_sec.values` 中的精确时长选项（未列出时使用从 `min` 到 `max` 的整秒数）的 时长 / Duration，分别写入 `aspect_ratio`、`resolution` 和 `duration_sec`。对既没有 `continuation_video` 输入也没有 `continuation_seconds` 值的调用，它隐藏已声明的 `continuation_seconds` 标签。它的 `@` 过滤条件取 schema 中 `reference` 输入的媒体类型（列出的或作为键的）和它的 `max`。目录不知道的 schema 不给出标签，也不给出过滤条件，所以节点编辑器显示已声明参数的标签，并提供所有媒体类型。它的文字是 描述画面，输入 @ 引用素材 / Describe the shot; type @ to cite an item、渲染新版本 / Render new version，以及该类型的进行中文字 渲染中… / Rendering… |
| `tool.call.toolview` 键 `dv_shot_render` | 对话卡片，使用默认优先级 0。`@dv/ui-composer` 以优先级 1 为每个操作工具注册一行，以优先级 0.5 为 `DV_TOOL_LABELS` 里的每个工具注册一行，所以卡片取代这些行显示 |
| `dvHistory.rows` 匹配 `shot.render` | 历史行：没有主题文字，缩略图是该记录的最后一帧静帧，没有时用它的第一个产出 |

| 对话卡片部分 | 值 |
| --- | --- |
| 标题 | `@dv/ui-kit` 的 `operationLabel('shot.render', …)`：操作在 `GET /api/dv/operations` 里的标签（渲染镜头 / Render shot），没有时用 `shot.render` |
| 模型行（`data-testid="dv-composer-render-model"`） | 调用的 `model`，和按 `GET /api/dv/tasks` 里的标签显示的 `task`（没有标签时显示任务名），用 ` · ` 连接（例如任务 `ref2v` 显示 `fasth3 · 参考图生成` / `fasth3 · From references`） |
| 提示词 | 调用的 `prompt` |
| 状态 | 调用结束前为 渲染中… / Rendering…，之后为 已渲染 / Rendered；失败的调用为 生成失败 / Render failed |
| 媒体 | 结果展示元数据里的第一个产出，即视频，经 `dv.media` 以用途 `loop` 绘制：静音、循环、带控件，以图片产出为封面 |
| 在历史中查看 / Show in history（`data-testid="dv-composer-open-history"`） | 出现在已结束的调用上；派发 `dv:history-focus` `{session, toolCall}`，历史面板选中这次调用写出的记录 |

参数还在流式到达时，卡片显示已有的部分。两个列表加载完成前，或读取失败时，标题按上表回退，模型行显示任务名。

验证区（片段验证 / Clip verification）在 `GET /api/dv/operations` 声明了 [`@dv/inspector`](../inspector/README.zh.md) 的 `inspect.verify`、且所显示的版本有视频产出时显示。它的 验证片段 / Verify clip 按钮经 `host.run` 对该视频运行 `inspect.verify`，不带 `fresh_checks`，所以操作会沿用同一段 prompt 之前验证的检查项，只为没验证过的 prompt 生成新检查项；视频已有验证时按钮显示 重新验证 / Verify again，最新一次验证运行时显示 验证中… / Verifying…。按钮下方显示该视频最新一条 `inspect.verify` 记录的失败原因，或各判断结果的数量，每个数量前有一个对应颜色的圆点（绿色 N 项符合 / N met，红色 N 项不符合 / N not met，灰色 N 项看不出 / N unsure），检查项的来源（问题沿用自 {time} 的验证 / Checks reused from the verification of {time}，或 这次新生成了 N 个问题 / This verification made N new checks），不符合或看不出的检查项，以及 查看详情 / Details 按钮。鼠标悬停在按钮上时说明它是否沿用检查项以及大约耗时。详情作为第二页盖住整个编辑窗口，带 ← 返回 / ← Back，按 Esc 效果相同：帧图，点击打开素材预览；检查项的来源；折叠的 问题检查 / Check review，列出复查的每处修改及其类型（删掉 / Removed、改写 / Rewritten、拆分 / Split、移到声音 / Moved to sound、补充 / Added）、检查项、替换后的检查项和理由，或显示 问题没有修改 / no check changed；每个画面检查项及其判断和依据；以及 未检查（需要听声音） / Not checked (needs the sound) 和声音检查项。缺少本区所显示字段的报告不显示。

在声明了 `inspect.improve_prompt`、且最新一次验证有不符合或看不出的检查项时，优化 prompt / Improve prompt 对这次验证运行它，运行期间显示 优化中… / Improving…。最新一条这样的记录显示失败原因，或 查看 prompt / View prompt；点开后显示修改列表、该版本的 prompt 与新 prompt 的逐词对比（删掉的词红色加删除线，新增的词绿色），以及 更新当前 prompt / Update current prompt。这个按钮经 `replacePrompt` 把新 prompt 交给编辑器的输入框，不发送任何东西，并提示 已替换上方的 prompt，点生成新版本即可渲染。 / The prompt above is replaced; render a new version to use it.

prompt 历史折叠在 Prompt 历史（N） / Prompt history (N) 下，按从新到旧为节点的每个版本列出一条，带该版本的 prompt 和时间（渲染 v{n} / Rendered v{n}，第一个标 原始 / original）；`inspect.improve_prompt` 改写的 prompt 只有在某个版本用它渲染后才有条目。一个条目显示 输入框中 / In the composer：输入框仍是最近一次交给它的条目的 prompt 时标那一条，否则输入框是所显示版本自己的 prompt 时标该版本那一条；之后在输入框里打的修改不算，改写后的 prompt 不标任何条目。其他条目提供 对比 / Compare，即输入框的 prompt 与该条目的逐词对比，以及 使用这个 / Use this one，把该条目的 prompt 交给输入框，输入框从它重新开始，不带任何未发送的草稿。没有 prompt 的版本没有历史。

-----

<a id="understand-the-implementation"></a>
## 理解实现

`src/client/index.ts` 导出一次 `defineGenerationUi` 调用的 `inject` 和 `apply`，该调用的 `bar` 就是参数栏。文本模型（例如任务 `t2v` 的 `fasth3`）的 schema 没有 `reference` 输入，所以参数栏的过滤条件不写出任何媒体类型，节点编辑器不提供参考。声明的 `preview` 选出图片产出，套件把它用作卡片的媒体、编辑器和对话卡片的封面，以及历史缩略图。套件在对话卡片或节点编辑器第一次订阅时读取 `GET /api/dv/operations` 和 `GET /api/dv/tasks`，读取失败后在下一次订阅时再读取（`@dv/ui-kit` 的 `loadedOnce`）；解析后的参数、产出和历史链接来自 `@dv/ui-kit/tool-rows.tsx`。

| 文件 | 内容 |
| --- | --- |
| [`src/index.ts`](src/index.ts) | 不做任何事的 Host Loader 入口 |
| [`src/client/index.ts`](src/client/index.ts) | `shot` 节点的 `defineGenerationUi` 声明，含参数栏 |
| [`src/client/param-bar.ts`](src/client/param-bar.ts) | `shot.render` 的参数栏 |
| [`src/client/ShotSections.tsx`](src/client/ShotSections.tsx) | 声明的 `editorSection`：先是验证区，然后是 prompt 历史 |
| [`src/client/VerifySection.tsx`](src/client/VerifySection.tsx) | 验证区、它的详情页和 prompt 改写 |
| [`src/client/PromptHistory.tsx`](src/client/PromptHistory.tsx) | prompt 历史 |
| [`src/client/PromptDiff.tsx`](src/client/PromptDiff.tsx) | 两个 prompt 的逐词对比，用 `diff` 包的 `diffWordsWithSpace` |
| [`src/client/FoldArrow.tsx`](src/client/FoldArrow.tsx) | 可折叠标题前的箭头：折叠时朝右，展开时朝下 |

-----

<a id="further-exploration"></a>
## 进一步探索

- [`@dv/shot-render`](../shot-render/README.zh.md)：`shot.render` 操作和它的智能体工具。
- [`@dv/inspector`](../inspector/README.zh.md)：验证区运行的 `inspect.verify` 和 `inspect.improve_prompt`。
- [`@dv/ui-generation`](../ui-generation/README.zh.md)：`defineGenerationUi`、节点卡片和编辑器，以及对话卡片。
- [`@dv/ui-canvas`](../ui-canvas/README.zh.md)：`shot` 节点类型所填的画布节点契约。
- [`@dv/ui-composer`](../ui-composer/README.zh.md)：对话里的工具行和工具名，以及绘制参数栏的 `dv.prompt` 输入框。

-----

<a id="model-experience"></a>
## 模型体验

无，作为浏览器端的画布节点和工具卡片；它显示 `dv_shot_render` 的调用和结果，它的 重试 / Retry 和 渲染新版本 / Render new version 写出 `shot.render` 记录，它的 验证片段 / Verify clip 和 优化 prompt / Improve prompt 写出 `inspect.verify` 和 `inspect.improve_prompt` 记录，这些都是用户的画布写入，只通过 [`@dv/project`](../project/README.zh.md) 到达智能体的模型。这两个操作自己的模型请求见 `@dv/inspector`。

#### KV Cache 影响

无；本包自身不向模型发送任何内容。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **输入框的测试 ID** — 对话卡片的模型行保留来自 `@dv/ui-composer` 的测试 ID `dv-composer-render-model`；历史链接是 `@dv/ui-kit` 共用的 `HistoryLink`，e2e 故事 `history.e2e.ts` 在工具行上按它的测试 ID `dv-composer-open-history` 选取。
