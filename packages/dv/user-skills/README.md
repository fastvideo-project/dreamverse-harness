---
description: "Persistent user-uploaded skills for DreamVerse: validates, stores, deletes, serves authenticated /api/dv/skills* HTTP routes, and mounts standalone skills and multi-skill plugins into ctx.skills."
kind: "package-reference"
---

# @dv/user-skills

English | [中文](README.zh.md)

## Summary

Use this package to persist and serve user-uploaded skills in DreamVerse. `DvUserSkills` manages a disk-backed library of standalone skills and multi-skill plugins, exposes authenticated `/api/dv/skills*` HTTP routes for `@dv/ui-skills`, and mounts both standalone skills (`user-skills`) and every plugin (`user-skills-<name>`) into the same global `ctx.skills` scope so they behave identically across My Skills, Available skills, and `/skill-name` composer invocations.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount `dv-user-skills` in a composition with `skills` (`@deepseek-ai/dsh-skill`) and, for browser uploads, `connection`. The DreamVerse bundle sets `libraryDir` to `$DSH_HOME/dreamverse-skills` (default `~/.dsh/dreamverse-skills`).

```yaml
- id: dv-user-skills
  name: '@dv/user-skills'
  config:
    libraryDir: ~/.dsh/dreamverse-skills
```

| Field | Default | Meaning |
| --- | --- | --- |
| `libraryDir` | required | Directory storing standalone `<name>/SKILL.md` folders and `.plugins/<plugin>/` groups |
| `uploadBytes` | `8388608` | Maximum compressed bytes per upload or import request |
| `extractedBytes` | `33554432` | Maximum uncompressed bytes extracted per request |
| `archiveFiles` | `256` | Maximum files or archive entries per request |

| Route | Method | Request | Response |
| --- | --- | --- | --- |
| `/api/dv/skills` | GET | none | `SavedSkill[]` sorted by name, with `plugin` set for grouped skills |
| `/api/dv/skills/upload?filename=...` | POST | raw Markdown or single-skill ZIP body | `SavedSkill` |
| `/api/dv/skills/import` | POST | raw file with `?filename=...` or multipart `file` fields | `SkillImport` (`{skills, plugin?}`) |
| `/api/dv/skills/read?name=...` | GET | query `name` | `SavedSkillText` (`{name, description, instructions, path}`, where `path` is the skill's SKILL.md, standalone or in its plugin's folder) |
| `/api/dv/skills/create` | POST | JSON `{name, description, instructions}` | `SavedSkill`; written as SKILL.md and checked like an upload |
| `/api/dv/skills/update` | POST | JSON `{name, description, instructions}` | `SavedSkill`; replaces the description and instructions in one rename of SKILL.md, keeping the name, the other frontmatter keys and the other bundle files, and refreshes the skill's provider |
| `/api/dv/skills/delete?name=...` | POST | query `name` | `{name}` |

All uploads validate UTF-8 text, YAML frontmatter (`name`, `description`, invocation flags), nonempty instructions, safe archive paths, and extraction bounds before publishing atomically. Multi-skill imports group all member skills under `.plugins/<first-skill-name>/` and mount a `FileSystemSkillProvider` immediately; deleting a plugin's last member removes the plugin directory and unmounts its provider. Duplicate names return `409 skill_exists`, invalid bundles return `400 invalid_skill`, and missing skills on delete return `404 skill_not_found`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`UserSkillStore` in [`src/store.ts`](src/store.ts) serializes mutations, validates Markdown and ZIP payloads with `fflate` and `yaml`, publishes complete directories via temporary staging and atomic rename, and cleans up empty plugin folders on delete. `DvUserSkills` in [`src/index.ts`](src/index.ts) registers both the standalone `user-skills` `FileSystemSkillProvider` and one `user-skills-<plugin>` provider per saved plugin directly on `ctx.skills`, invalidates or unmounts providers immediately on write/delete, checks global and default-preset skill collisions before publishing, and registers the authenticated Fetch routes on `ctx.connection`.

| File | Content |
| --- | --- |
| [`src/store.ts`](src/store.ts) | `UserSkillStore`, `UserSkillError`, `USER_SKILL_ROUTES`, and `userSkillRoutes` |
| [`src/index.ts`](src/index.ts) | `DvUserSkills`, `Config`, and `ctx.skills` / `ctx.connection` lifecycle wiring |

-----

<a id="further-exploration"></a>
## Further Exploration

- [`@dv/ui-skills`](../ui-skills/README.md): the Skills page that lists, uploads, imports, writes, edits, and deletes user skills.
- [`@dv/bundle`](../../bundle/dv/README.md): wires `dv-user-skills` into DreamVerse profiles.

-----

<a id="model-experience"></a>
## Model Experience

### Tool definitions

#### What the model sees

The package registers no tool, so the tool list is unchanged.

#### Token effect

No tokens: the tool list is unchanged.

#### KV Cache effect

The tool section is unchanged, so the cached prefix stays intact.

### Tool results

#### What the model sees

The package registers no tool, so no tool result comes from it.

#### Token effect

No tokens: no tool result.

#### KV Cache effect

Nothing is appended to the conversation, so the cached prefix stays intact.

### Skill

#### What the model sees

Every saved user skill that allows model invocation (`disable-model-invocation` not set to `true`) appears in the `ctx.skills` catalog with its frontmatter `name` and `description`. Loading a user skill returns its Markdown body and resource directory path through the standard skill loader.

#### Token effect

One catalog line per model-invocable uploaded skill while saved in `libraryDir`; loading a skill appends its Markdown body to the conversation.

#### KV Cache effect

Catalog entries sit in the stable skill section; uploading or deleting a model-invocable skill updates the catalog for subsequent turns. A loaded skill is appended as a tool result or user invocation message, keeping the cached prefix intact.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single library per Harness home** — Uploaded skills live in `libraryDir` for the current Harness installation rather than per-project or per-account storage.
