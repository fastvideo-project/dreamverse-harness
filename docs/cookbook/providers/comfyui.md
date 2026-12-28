# Maintain the ComfyUI provider

English | [中文](comfyui.zh.md)

For deployment and model files, see the [provider README](../../../packages/dv/comfyui/README.md). To add a workflow using existing nodes, import it from [Settings](../../../packages/dv/ui-comfyui/README.md).

## Update an integration

1. For a new widget or subgraph format, compare a saved UI workflow with its API export and the worker's `/object_info`. Update [ui-convert.ts](../../../packages/dv/comfyui/src/ui-convert.ts) and test both node orders. Every link must resolve to an executable node.
2. For a new loader or output, update [analyze.ts](../../../packages/dv/comfyui/src/analyze.ts). Check prompt bindings, optional media and the exact frame counts offered by the schema. Keep download selection in [client.ts](../../../packages/dv/comfyui/src/client.ts) consistent with media conversion in [workflow.ts](../../../packages/dv/comfyui/src/workflow.ts).
3. Validate new binding fields in [store.ts](../../../packages/dv/comfyui/src/store.ts) before saving. Keep settings in Cordis. The shared registry handles stale reads and disposal. A graph or binding change must change the workflow stamp even when the byte count stays the same.

## Verify the result

Run `pnpm exec vitest run packages/dv/comfyui/tests packages/dv/ui-comfyui/tests packages/bundle/dv/tests/comfyui.spec.ts` with FFmpeg and FFprobe available. For a live run, set `DV_COMFYUI_REAL_URL` to a worker with the FastH3 files. This submits GPU jobs. Check that the generated clips decode and that each last frame is present. Record the template, task and media properties with the test results.
