---
description: "DreamVerse 持久用户上传技能包：校验、保存、删除上传技能，提供鉴权的 /api/dv/skills* HTTP 路由，并将独立技能与多技能插件挂载到同一全局 ctx.skills 作用域。"
kind: "package-reference"
---

# @dv/user-skills

[English](README.md) | 中文

## 概述

使用本包在 DreamVerse 中持久化保存并提供用户上传的技能。`DvUserSkills` 管理磁盘上的独立技能与多技能插件库，为 `@dv/ui-skills` 提供经认证的 `/api/dv/skills*` HTTP 路由，并将独立技能（`user-skills`）和每个插件（`user-skills-<name>`）挂载到同一个全局 `ctx.skills` 作用域，使它们在我的 Skills、可用技能和输入框 `/skill-name` 中表现一致。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在挂载了 `skills`（`@deepseek-ai/dsh-skill`）的组合中挂载 `dv-user-skills`；浏览器上传还需挂载 `connection`。DreamVerse bundle 将 `libraryDir` 设为 `$DSH_HOME/dreamverse-skills`（默认 `~/.dsh/dreamverse-skills`）。

```yaml
- id: dv-user-skills
  name: '@dv/user-skills'
  config:
    libraryDir: ~/.dsh/dreamverse-skills
```

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `libraryDir` | 必填 | 保存独立 `<name>/SKILL.md` 目录和 `.plugins/<plugin>/` 分组的根目录 |
| `uploadBytes` | `8388608` | 单次上传或导入请求的压缩字节数上限 |
| `extractedBytes` | `33554432` | 单次请求解压后的总字节数上限 |
| `archiveFiles` | `256` | 单次请求允许的最大文件或归档条目数 |

| 路由 | 方法 | 请求 | 响应 |
| --- | --- | --- | --- |
| `/api/dv/skills` | GET | 无 | 按名称排序的 `SavedSkill[]`，分组技能附带 `plugin` 字段 |
| `/api/dv/skills/upload?filename=...` | POST | Markdown 或单技能 ZIP 原始请求体 | `SavedSkill` |
| `/api/dv/skills/import` | POST | 带 `?filename=...` 的原始文件或 multipart `file` 字段 | `SkillImport`（`{skills, plugin?}`） |
| `/api/dv/skills/read?name=...` | GET | 查询参数 `name` | `SavedSkillText`（`{name, description, instructions, path}`，`path` 是该技能的 SKILL.md，位于独立技能目录或其插件目录中） |
| `/api/dv/skills/create` | POST | JSON `{name, description, instructions}` | `SavedSkill`；写成 SKILL.md，并按上传的规则校验 |
| `/api/dv/skills/update` | POST | JSON `{name, description, instructions}` | `SavedSkill`；以一次 SKILL.md 重命名替换描述和指令，保留名称、其他 frontmatter 键和其他包内文件，并刷新该技能的提供者 |
| `/api/dv/skills/delete?name=...` | POST | 查询参数 `name` | `{name}` |

所有上传在原子发布前都会校验 UTF-8 文本、YAML 头部（`name`、`description` 和调用标记）、非空指令、安全归档路径与解压上限。多技能导入会将全部成员放入 `.plugins/<首个技能名>/` 并立即挂载 `FileSystemSkillProvider`；删除插件的最后一个成员时会移除插件目录并卸载其提供方。重名返回 `409 skill_exists`，无效技能返回 `400 invalid_skill`，删除不存在的技能返回 `404 skill_not_found`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

[`src/store.ts`](src/store.ts) 中的 `UserSkillStore` 串行化写入，使用 `fflate` 与 `yaml` 校验 Markdown 和 ZIP 载荷，通过临时目录与原子重命名发布完整目录，并在删除时清理空插件目录。[`src/index.ts`](src/index.ts) 中的 `DvUserSkills` 直接在 `ctx.skills` 上注册独立 `user-skills` 与各插件 `user-skills-<plugin>` 的 `FileSystemSkillProvider`，在写入或删除时立即刷新或卸载提供方，在发布前检查全局及默认预设的技能重名冲突，并在 `ctx.connection` 上注册认证 Fetch 路由。

| 文件 | 内容 |
| --- | --- |
| [`src/store.ts`](src/store.ts) | `UserSkillStore`、`UserSkillError`、`USER_SKILL_ROUTES` 与 `userSkillRoutes` |
| [`src/index.ts`](src/index.ts) | `DvUserSkills`、`Config` 以及 `ctx.skills` / `ctx.connection` 生命周期挂载 |

-----

<a id="further-exploration"></a>
## 进一步阅读

- [`@dv/ui-skills`](../ui-skills/README.zh.md)：列出、上传、导入、新建、编辑与删除用户技能的技能页面。
- [`@dv/bundle`](../../bundle/dv/README.zh.md)：将 `dv-user-skills` 接入 DreamVerse 预设配置。

-----

<a id="model-experience"></a>
## 模型体验

### 工具定义

#### 模型看到的内容

本包不注册任何工具，因此工具列表保持不变。

#### Token 影响

无 token 增加：工具列表未改变。

#### KV 缓存影响

工具区段未改变，缓存前缀保持完整。

### 工具结果

#### 模型看到的内容

本包不注册任何工具，因此不产生工具结果。

#### Token 影响

无 token 增加：不产生工具结果。

#### KV 缓存影响

不会向对话追加内容，缓存前缀保持完整。

### 技能

#### 模型看到的内容

每个允许模型调用（未设置 `disable-model-invocation: true`）的已保存用户技能都会以 YAML 头部的 `name` 和 `description` 出现在 `ctx.skills` 目录中。加载用户技能时，标准技能加载器会返回其 Markdown 正文与资源目录路径。

#### Token 影响

每个保存在 `libraryDir` 中且允许模型调用的上传技能在目录中占一行；加载技能时将其 Markdown 正文追加到对话中。

#### KV 缓存影响

技能目录条目位于稳定的技能区段；上传或删除允许模型调用的技能会更新后续轮次的目录。加载技能的正文以工具结果或用户调用消息追加，不破坏缓存前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **每个 Harness 主目录对应一个技能库** — 上传技能保存在当前 Harness 实例的 `libraryDir` 中，不按项目或账号隔离。
