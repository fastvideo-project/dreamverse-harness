/**
 * Persistent user-uploaded skills service for DreamVerse. Owns the disk library, authenticated `/api/dv/skills*` HTTP
 * routes, and skill-registry mounting for both standalone uploads and multi-skill plugins in one consistent global
 * `ctx.skills` scope.
 *
 * @module @dv/user-skills
 */
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  USER_SKILL_ROUTES, UserSkillError, UserSkillStore, userSkillRoutes,
  type SavedSkill, type SavedSkillText, type SkillImport, type SkillText, type UserSkillHooks, type UserSkillLimits,
} from './store.ts'

export {
  USER_SKILL_ROUTES, UserSkillError, UserSkillStore, userSkillRoutes,
  type SavedSkill, type SavedSkillText, type SkillImport, type SkillText, type UserSkillHooks, type UserSkillLimits,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User-uploaded skill library, HTTP routes, and skill-registry mounts. */
    dvUserSkills: DvUserSkills
  }
}

/** Configuration of the user-skills plugin. */
export interface Config {
  /** Directory storing standalone user skills and `.plugins/<name>/` groups. */
  libraryDir: string
  /** Maximum compressed user skill upload bytes. */
  uploadBytes?: number
  /** Maximum uncompressed user skill bundle bytes. */
  extractedBytes?: number
  /** Maximum entries per uploaded skill archive or batch. */
  archiveFiles?: number
}

/** Runtime schema of {@link Config}. */
export const Config: z<Config, Required<Config>> = z.object({
  libraryDir: z.string().required(),
  uploadBytes: z.natural().min(1).default(8 * 1024 * 1024),
  extractedBytes: z.natural().min(1).default(32 * 1024 * 1024),
  archiveFiles: z.natural().min(1).default(256),
})

interface MountedProvider {
  invalidate: () => void
  dispose: () => Promise<void>
}

/** Register one isolated `FileSystemSkillProvider` directly on `owner.skills`. */
function mountFilesystemProvider(owner: Context, providerName: string, path: string): MountedProvider {
  let invalidate: (() => void) | undefined
  let provider: FileSystemSkillProvider | undefined
  const unregister = owner.skills.registerProvider((control) => {
    invalidate = control.invalidate
    provider = new FileSystemSkillProvider(owner, control, {
      providerName, includeDefaultRoots: false, customSkillDirs: [path],
    })
    return provider
  })
  return {
    invalidate: () => { invalidate?.() },
    dispose: async () => {
      unregister()
      await provider?.dispose()
    },
  }
}

/** Cordis service managing DreamVerse's persistent user-uploaded skills and plugins. */
export default class DvUserSkills extends Service {
  static Config = Config

  readonly store: UserSkillStore
  private readonly config: Required<Config>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'dvUserSkills')
    this.config = Config(config)

    let skillsOwner: Context | undefined
    let standaloneProvider: MountedProvider | undefined
    const mountedPlugins = new Map<string, MountedProvider>()

    this.store = new UserSkillStore(this.config.libraryDir, {
      uploadBytes: this.config.uploadBytes,
      extractedBytes: this.config.extractedBytes,
      files: this.config.archiveFiles,
    }, {
      ensureAvailable: async (name) => {
        const skills = ctx.get('skills')
        if (skills === undefined) return
        await skillMounts.await()
        const registered = await skills.list()
        if (registered.some(skill => skill.name === name)) {
          throw new UserSkillError(409, 'A skill already uses this name; choose a different name', 'skill_exists')
        }
        const presets = ctx.get('agentPresets')
        if (presets !== undefined) {
          try {
            await using lease = await presets.acquireScope()
            const scoped = await skills.list({ scope: lease.key })
            if (scoped.some(skill => skill.name === name)) {
              throw new UserSkillError(409, 'A skill already uses this name; choose a different name', 'skill_exists')
            }
          } catch (error) {
            if (error instanceof UserSkillError) throw error
          }
        }
      },
      onChanged: (plugin) => {
        if (plugin === undefined) standaloneProvider?.invalidate()
        else mountedPlugins.get(plugin)?.invalidate()
      },
      mountPlugin: async (path, name) => {
        if (ctx.get('skills') === undefined) throw new Error('Skill registry is unavailable')
        await skillMounts.await()
        const owner = skillsOwner
        if (owner === undefined) throw new Error('Skill registry is unavailable')
        mountedPlugins.set(name, mountFilesystemProvider(owner, `user-skills-${name}`, path))
      },
      unmountPlugin: async (name) => {
        const entry = mountedPlugins.get(name)
        mountedPlugins.delete(name)
        await entry?.dispose()
      },
    })

    // Mount standalone skills and every saved plugin in the same global `ctx.skills` scope.
    const skillMounts = ctx.inject(['skills'], async (owner) => {
      skillsOwner = owner
      owner.effect(function* () {
        yield async () => {
          const active = [standaloneProvider, ...mountedPlugins.values()].filter((entry): entry is MountedProvider => entry !== undefined)
          standaloneProvider = undefined
          mountedPlugins.clear()
          skillsOwner = undefined
          await Promise.all(active.map(entry => entry.dispose()))
        }
      }, 'dvUserSkills providers')
      standaloneProvider = mountFilesystemProvider(owner, 'user-skills', this.config.libraryDir)
      const plugins = await this.store.plugins()
      for (const { path, name } of plugins) {
        mountedPlugins.set(name, mountFilesystemProvider(owner, `user-skills-${name}`, path))
      }
    })

    ctx.inject(['connection'], (connected) => {
      for (const route of this.fetchRoutes()) {
        connected.effect(() => {
          const dispose = connected.connection.fetch.register(route)
          return () => { void dispose() }
        }, `dvUserSkills ${route.path}`)
      }
    })
  }

  /** @returns the authenticated Fetch routes for listing, reading, writing, uploading, importing, and deleting user skills. */
  fetchRoutes(): ConnectionFetchRoute[] {
    return userSkillRoutes(this.store)
  }
}
