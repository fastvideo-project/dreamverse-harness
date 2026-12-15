---
description: "Connect a ComfyUI worker, review workflow bindings and manage the models available in DreamVerse chat."
kind: "package-reference"
---

# @dv/ui-comfyui

English | [中文](README.zh.md)

## Summary

Open **Settings → ComfyUI workflows** to connect a worker and choose which workflows appear in the chat model picker.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Enter a worker URL reachable from the DreamVerse host. Choose **Save and test connection**. A valid URL can be saved while the worker is offline. Clear the field and save to disconnect without deleting workflows.

Drop a workflow JSON or a ComfyUI PNG with an embedded prompt. Check the detected task and resolve warnings under **Advanced** before saving. Disable a workflow to hide it from the picker. Delete removes a custom workflow from the host.

<a id="understand-the-implementation"></a>
## Understand the implementation

The browser contributes one `settings.section` and writes `baseUrl` and `disabledWorkflows` through the revisioned `dv-comfyui` Cordis form. The host handles worker requests and stores workflow graphs. Disposing the plugin removes the section.

<a id="further-exploration"></a>
## Further Exploration

See [worker configuration and supported inputs](../comfyui/README.md).

<a id="model-experience"></a>
## Model Experience

### Workflow selection

#### What the model sees

Enabled workflows appear in `dv_models_list`. Their descriptions and extra parameters guide the model when it prepares a request.

#### Token effect

The page adds no prompt text. Catalog tools return the requested metadata.

#### KV Cache effect

Settings changes leave existing conversation messages intact.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A non-loopback browser connection cannot write Cordis settings. Use a local connection to change the URL or enabled workflows. UI-format JSON needs a running worker for the node definitions.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer notes</summary>

No invariant companion is published because the page reads workflow state from the host and owns no separate model registry. The client tests exercise form updates, failed saves and section disposal.

</details>
