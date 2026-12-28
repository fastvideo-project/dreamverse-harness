---
description: "The DreamVerse Skills page: a 技能 / Skills entry in the left navigator that lists the skills a creator can start with /name, with 使用 / Use, which puts /name into the chat composer."
kind: "package-reference"
---

# @dv/ui-skills

English | [中文](README.zh.md)

## Summary

Use this package to show creators the skills of DreamVerse, the written procedures the agent follows. The package adds 技能 / Skills to the left navigator below 首页 / Home; the page lists every skill a creator can start with `/name`, one card each. 使用 / Use closes the page and puts `/name` into the chat composer. Skills that the agent uses only for itself (such as `fasth3-text-prompting`) declare that users cannot invoke them, so the page does not list them.

The composer’s Skills button and the sidebar Skills entry both open the page. The Skills page shows two sections under one search box, which filters both by name or description: **Your skills**, the uploaded library with its upload box, and **Built-in skills**, the skills the agent can use apart from those in the library, so a saved skill appears once. Each section reads its own list, so a failed built-in read shows its error and **Retry** while **Your skills** stays. Upload Markdown files with YAML `name` and `description` frontmatter and nonempty instructions, or a ZIP with one or more skill folders, each containing a `SKILL.md` and its resources. A single skill appears as its own row; importing multiple skills together registers one skill plugin, whose rows **Your skills** shows under **Skill plugin · name** after the standalone skills. Uploads are managed by [`@dv/user-skills`](../user-skills/README.md), saved on the server under `$DSH_HOME/dreamverse-skills` (default `~/.dsh/dreamverse-skills`), survive restarts, and are available before any chat exists. Failed uploads display a highlighted **Skill upload failed** alert directly below **Choose file** with the server's reason, auto-expanded Markdown and ZIP format examples for invalid files, or YAML `name` rename guidance for duplicate names, while keeping existing skills visible until another file is chosen. **New skill** in **Your skills** opens a dialog with **Name**, **Description** and **Instructions**; the dialog is a panel that slides in from the right edge. Clicking a saved skill opens the same panel titled by its name, with its fields, the path of its SKILL.md at the bottom, and **Delete** left of **Save**, which deletes the skill and its folder after a confirmation, and its skill plugin with its last member; the name is fixed because it is the `/name` command, and **Use** stays a separate button on the row. Clicking a built-in skill opens the same panel read-only, without **Save** or **Delete**, with the skill's file, or a note that a plugin provides it at run time; it is read through `GET /api/dv/skills/built-in` of [`@dv/api`](../api/README.md) from the catalog view of the chat the list comes from. Use prefills `/name`. Names already registered by the host or saved in this library are refused without replacing the existing skill. This library belongs to the current Harness installation; it is not a separate account or browser-local store. The file picker button and empty-selection text follow the page language; the selected filename is displayed unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin in a profile that stacks `dsh-web-app` (which provides the sidebar, the main column, the `skills` Remote, and the client module loader) and `@dv/ui-shell` (whose navigator lists the `sidebar.panellist` entries below 首页). Build the browser bundle first: `pnpm run build` writes `lib/client.js`.

```yaml
- id: dv-ui-skills
  name: '@dv/ui-skills'
```

The Host half registers nothing. The browser half registers the page in the `main` slot under the panel id `skills`, the navigator entry in `sidebar.panellist` with order 2, after 插件 / Plugins, and the Skills button of the composer in `conversation.input.left`. Every DreamVerse chat uses the one DreamVerse agent preset, so the page reads the list through the session the chat shows, else through the newest listed session.

| Gesture | Request or event |
| --- | --- |
| Open 技能 / Skills | `skills/list` Remote with the chat session; the list is read each time the page opens |
| 使用 / Use on a card | writes `/name ` into the launching composer’s session draft (or the right-panel session when opened from the sidebar) before closing the page, then focuses the input; if no session input is ready, falls back to `dv:compose` `{text: '/name', refs: []}` |
| 重试 / Retry after a failed read | `skills/list` again |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`apply` builds the injected `list` and `use` actions and registers the page, the entry, and the composer button through `ctx.effect`, so disposing the plugin removes all three. `SkillsPage` renders `SkillList`, which keeps one read state (`loading`, `ready`, `failed`) and sorts the skills by name.

| File | Content |
| --- | --- |
| [`src/index.ts`](src/index.ts) | The inert Host entry |
| [`src/css-modules.d.ts`](src/css-modules.d.ts) | The type of the CSS Module imports |
| [`src/client/index.ts`](src/client/index.ts) | The registrations, the session choice for the list, and the 使用 action |
| [`src/client/SkillsPage.tsx`](src/client/SkillsPage.tsx) | The page, its cards, and the navigator icon |
| [`src/client/SkillsPage.module.css`](src/client/SkillsPage.module.css) | Styles of the page and its sections |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@dv/bundle`](../../bundle/dv/README.md) — the DreamVerse profile, which mounts this package.
- [`@dv/ui-shell`](../ui-shell/README.md) — the navigator that lists the sidebar pages.
- [`@dv/ui-composer`](../ui-composer/README.md) — the `dv:compose` prefill.
- [`@deepseek-ai/dsh-tool-skill`](../../skill/tool-skill/README.md) — the `/name` invocation and the model's skill list.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-skill`; 使用 only fills the composer, and the skill reaches the model when the user sends the message and `dsh-tool-skill` injects the named skill.

#### KV Cache effect

None; the page sends nothing to a model.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **English descriptions** — the cards show each skill's `description` as its file writes it; skill files carry one description, which the model also reads, so the page has no Chinese text for them.
- **Built-in list requires a session** — Built-in skills uses the session-addressed Remote; Your skills and uploads do not require one. Bundled resources are stored unchanged; uploading a script does not add tools or execute it.
