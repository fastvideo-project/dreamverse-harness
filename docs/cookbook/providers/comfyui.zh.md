# 维护 ComfyUI 提供方

[English](comfyui.md) | 中文

部署方式和模型文件见[提供方说明](../../../packages/dv/comfyui/README.zh.md)。如果工作流使用已有节点，在[设置](../../../packages/dv/ui-comfyui/README.zh.md)中导入即可。

## 更新集成

1. 支持新的控件或子图格式时，对照保存的 UI 工作流、导出的 API 工作流和工作节点的 `/object_info`。更新 [ui-convert.ts](../../../packages/dv/comfyui/src/ui-convert.ts)，并测试两种节点顺序。所有链接都应指向可执行节点。
2. 支持新的加载或输出节点时，更新 [analyze.ts](../../../packages/dv/comfyui/src/analyze.ts)。检查提示词绑定、可选媒体和输入定义提供的确切帧数。确保 [client.ts](../../../packages/dv/comfyui/src/client.ts) 选择的下载文件与 [workflow.ts](../../../packages/dv/comfyui/src/workflow.ts) 的媒体转换逻辑一致。
3. 保存前在 [store.ts](../../../packages/dv/comfyui/src/store.ts) 中校验新增的绑定字段。设置由 Cordis 管理。共享注册表负责处理过期读取和资源释放。更改工作流图或绑定后，即使字节数相同，工作流摘要也必须更新。

## 验证结果

在可使用 FFmpeg 和 FFprobe 的环境中运行 `pnpm exec vitest run packages/dv/comfyui/tests packages/dv/ui-comfyui/tests packages/bundle/dv/tests/comfyui.spec.ts`。若需实测，将 `DV_COMFYUI_REAL_URL` 设为已安装 FastH3 文件的工作节点地址。此操作将提交 GPU 任务。检查生成的视频能否解码，以及每段视频是否有尾帧。记录测试结果时注明模板、任务和媒体属性。
