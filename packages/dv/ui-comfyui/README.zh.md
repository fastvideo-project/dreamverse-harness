---
description: "连接 ComfyUI 工作节点，检查工作流绑定，并管理 DreamVerse 聊天可用的模型。"
kind: "package-reference"
---

# @dv/ui-comfyui

[English](README.md) | 中文

## 摘要

打开**设置 → ComfyUI 工作流**，连接工作节点并选择要显示在聊天模型选择器中的工作流。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

<a id="use-this-package"></a>
## 使用本包

输入 DreamVerse 主机可访问的工作节点地址，选择**保存并检查连接**。工作节点离线时也可保存有效地址。清空地址后保存即可断开连接，已保存的工作流会保留。

拖入工作流 JSON 或含有提示图的 ComfyUI PNG。保存前检查识别出的任务，并在**高级设置**中处理警告。停用工作流可将其从选择器中隐藏。删除操作会从主机移除自定义工作流。

<a id="understand-the-implementation"></a>
## 实现说明

浏览器注册一个 `settings.section`，通过带版本校验的 `dv-comfyui` Cordis 表单写入 `baseUrl` 和 `disabledWorkflows`。主机负责请求工作节点并保存工作流图。释放插件时会移除该设置区块。

<a id="further-exploration"></a>
## 延伸阅读

参阅[工作节点配置与支持的输入](../comfyui/README.zh.md)。

<a id="model-experience"></a>
## 模型体验

### 工作流选择

#### 模型看到的内容

启用的工作流出现在 `dv_models_list` 中。模型根据工作流说明和额外参数准备请求。

#### Token 影响

页面不会添加提示词。目录工具按需返回元数据。

#### KV Cache 影响

修改设置不会改写已有对话消息。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 浏览器通过非回环地址连接时无法写入 Cordis 设置。请通过本地连接修改地址或启用的工作流。导入 UI 格式 JSON 时需要从运行中的工作节点读取节点定义。

<a id="dev-note"></a>
### 开发说明

<details>
<summary>维护说明</summary>

页面从主机读取工作流状态，没有独立的模型注册表，因此不发布不变量检查模块。客户端测试覆盖表单更新、保存失败和设置区块释放。

</details>
