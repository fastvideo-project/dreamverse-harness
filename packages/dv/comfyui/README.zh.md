---
description: "连接运行中的 ComfyUI 工作节点，将用户上传的任意 ComfyUI 工作流（视频、图像和音频）与内置 FastH3 V2 一起动态注册到 DreamVerse 模型目录。"
kind: "package-reference"
---

# @dv/comfyui

[English](README.md) | 中文

## 摘要

连接任意运行中的 ComfyUI 工作节点，并将任意 ComfyUI 工作流（UI 格式 JSON、API 格式 JSON 或 ComfyUI 生成的 PNG）导入 DreamVerse，无需为单个工作流编写提供方代码。导入的工作流会持久化到磁盘，通过 ComfyUI 的 `/object_info` 自动解析，并与内置的 **FastH3 V2 (ComfyUI)** 工作流一起动态注册到 `dvModels`、`dv_models_list` 以及聊天模型选择器中。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 适用场景

当你需要通过本地或远程 ComfyUI GPU 工作节点（ComfyUI 0.36.0 及以上）在 DreamVerse 中生成视频（`t2v`、`i2v`、`l2v`、`fl2v`、`ref2v`、`v2v`）、图像（`t2i`）或音频（`t2a`）时，可使用 `@dv/comfyui`。

内置的 **FastH3 V2 (ComfyUI)** 工作流使用 [FastH3 文生视频工作流](https://comfy.org/hub/workflows/fastvideo-fasth3-text-to-video-4707fc533d15/) 中的以下四个权重文件：

| `ComfyUI/models` 下的目录 | 文件 |
| --- | --- |
| `diffusion_models` | `fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors` |
| `text_encoders` | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` |
| `vae` | `minimax_h3_video_vae_fp16.safetensors` |
| `vae` | `minimax_h3_audio_vae_fp32.safetensors` |

### 最小配置

在 GPU 工作节点上启动 ComfyUI：

```sh
python main.py --listen 127.0.0.1 --port 8188
```

在启动 [DreamVerse 组合包](../../bundle/dv/README.zh.md) 时设置 `DV_COMFYUI_URL`，或在 **设置 → ComfyUI 工作流**（由 `@dv/ui-comfyui` 提供）中直接填写工作节点地址。拖放任意 `.json`（UI 或 API 格式）或 ComfyUI 生成的 `.png` 文件即可导入。

使用 `ref2v` 时，不同类型的参考素材可以按任意顺序提交。同类型的素材按请求顺序填入对应的输入。重新导入已保存的工作流即可更新自动推断的帧率和音视频共用的帧数。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `baseUrl` | `""` | 预启动 ComfyUI 工作节点的 HTTP(S) 地址，例如 `http://127.0.0.1:8188` |
| `workflowsDir` | 可选 | 用户工作流（`<id>/workflow.json`）的存储目录 |
| `pollIntervalMs` | 1000 | 任务状态轮询间隔 |
| `requestTimeoutMs` | 10000 | 健康检查、节点替换查询及取消操作的超时时间。上传时限为该值的三倍。 |
| `objectInfoTimeoutMs` | 20000 | 工作节点输入定义查询的超时时间 |
| `jobTimeoutMs` | 1800000 | 包含排队时间的任务时限 |
| `disabledWorkflows` | `[]` | 从 `dvModels` 中隐藏的工作流 ID 列表（可用于停用 `fasth3-v2` 等内置工作流） |

-----

<a id="understand-the-implementation"></a>
## 实现说明

- **UI → API 转换（`src/ui-convert.ts`）**：基于工作节点实时返回的 `/object_info` 模式，将 ComfyUI UI 格式 JSON（`{ nodes, links, definitions }`）转换为 API 格式提示图，支持 V3 动态下拉（`COMFY_DYNAMICCOMBO_V3`）、自动扩展输入、`PrimitiveNode` 内联、静音/旁路/转接节点处理以及递归子图展平（`<parent>:<child>` ID）。
- **工作流分析与预检（`src/analyze.ts`）**：提取 ComfyUI PNG 中嵌入的 `prompt` 元数据块，识别正负提示词（`dv:*` 标题标签、UI 暴露输入及 `CONDITIONING` 反向追踪），通过下游槽位检查分类媒体加载器（`firstFrame`、`lastFrame`、`references`），对照 `/object_info` 检查缺失节点与缺失 COMBO 权重，并根据 `/object_info` 步长与帧率节奏自动生成多画幅 `frameSizes`（`16:9`、`9:16`、`1:1`、`4:3`、`3:4`）和 `1s–10s` 的 `numFramesByDurationSec` 帧数表。
- **持久化存储与动态同步（`src/store.ts`、`src/index.ts`）**：在 `workflowsDir` 中以原子重命名方式一并保存工作流图及其绑定，提供带鉴权的 `/api/dv/comfyui/*` 接口供设置界面（`@dv/ui-comfyui`）调用，并在启动及配置或工作流变更时实时差分同步 `dvModels` 注册项。
- **通用执行管线（`src/workflow.ts`、`src/client.ts`）**：将项目媒体素材上传至 ComfyUI 的 `/upload/image`，注入绑定输入与用户暴露的 `extra` 参数，裁剪未使用的可选参考加载节点，提交 `POST /prompt` 并轮询 `/history`，最后规范化输出（视频为 MP4 + FFmpeg 尾帧、图像为 PNG、音频为 PCM WAV + 探测时长）。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [维护 ComfyUI 提供方](../../../docs/cookbook/providers/comfyui.zh.md)
- [DreamVerse 模型目录](../models/README.zh.md)
- [镜头渲染与项目样片](../shot-render/README.zh.md)
- [FastH3 工作流文档](https://docs.comfy.org/tutorials/video/minimax/minimax-h3-fastvideo)

-----

<a id="model-experience"></a>
## 模型体验

### 目录条目与渲染输入

#### 模型可见内容

`dv_models_list` 会以 `<modality>/<task>/comfyui/<id>` 列出每个已启用工作流及其描述。`dv_models_get` 返回自动生成的时长范围、画幅比例、分辨率或图像像素步长、必填/可选媒体输入以及用户暴露的 `extra` 参数。请求校验器会报告空白提示词、媒体不匹配、不支持的尺寸或帧数、非法随机种子以及扩展参数的类型/范围/枚举错误。ComfyUI 的校验与执行报错会在渲染失败时一并返回。

#### Token 影响

每个已启用工作流会在列表响应中增加一条有界描述，并在查询模式时返回其几何与扩展参数定义。除非工作流清单显式提供可选的 `promptSkill`，否则本提供方不会增加系统提示词段落。

#### KV Cache 影响

目录读取与渲染结果以普通工具结果形式追加到对话中，不会改写先前提示词内容。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 图像与音频导入目前分别支持 `t2i` 和 `t2a`；视频支持完整的多输入任务集（`t2v`、`i2v`、`l2v`、`fl2v`、`ref2v`、`v2v`）。
- 工作节点搭建、自定义节点安装与模型权重部署由 ComfyUI 工作节点负责；缺失节点与缺失 COMBO 权重会在导入阶段提示。
- 若双模模板中的 `LoadImage` 节点默认处于旁路状态（`mode: 4`），当前仅注册启用中的模式（`t2v`）；使用浏览器端虚拟连线节点（`SetNode`/`GetNode`）的社区工作流需先在 ComfyUI 中导出 API 格式 JSON。
- 单次任务的默认时限为 30 分钟（含排队时间）。WebP 解码器按 ComfyUI 的等间隔输出方式，沿用首帧的时长。
- Cordis 管理工作节点地址和停用的工作流。提供方忽略旧的 `settings.json` 文件。仅保存在该文件中的偏好请在设置页重新填写。存储层仍可读取 `workflow.api.json` 和 `manifest.json` 文件对，直到下次覆盖保存。

<a id="dev-note"></a>
### 开发说明

<details>
<summary>维护者工作上下文 — 点击展开</summary>

共享模型注册表负责注册和释放。提供方不维护独立的运行时索引，因此不发布不变量检查模块。

单元测试与模拟组合测试位于 `packages/dv/comfyui/tests/`、`packages/dv/ui-comfyui/tests/` 和 `packages/bundle/dv/tests/comfyui.spec.ts`。若要针对真实工作节点运行在线 GPU 冒烟测试，请设置 `DV_COMFYUI_REAL_URL` 后运行 `pnpm exec vitest run packages/bundle/dv/tests/comfyui.spec.ts -t 'live ComfyUI worker'`。

</details>
