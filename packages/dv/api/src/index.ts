/**
 * Browser API of DreamVerse. While a Connection service is mounted, the plugin registers authenticated Fetch routes
 * under `/api/dv/*`; while a web server is mounted, it serves a project's changes as server-sent events at
 * `/dv/events`, admitting a request only when Connection accepts its cookie. The canvas, the timeline and the asset
 * pool panel read the project state through these routes and write records through `dvProject.run`, the same entry point
 * the agent's tools use.
 *
 * @module @dv/api
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-skill'
import * as SkillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ProjectId } from '@dv/project'
import type {} from '@dv/asset-pool'
import type {} from '@dv/models'
import { answer, ApiHandlers, ApiRequestError, type ApiServices, requireProject } from './api.ts'
import { assetImportRoutes } from './asset-import.ts'
import { serveEventStream } from './events.ts'
import { projectAdminRoutes } from './projects-admin.ts'
import { UserSkillStore, userSkillRoutes } from './user-skills.ts'

export { answer, ApiHandlers, ApiRequestError, messageOf, type ApiServices, type OperationRequest, type WireProject } from './api.ts'
export { ASSET_IMPORT_ROUTE } from './asset-import.ts'
export { frameOf, serveEventStream, type EventStreamSources } from './events.ts'
export { PROJECT_ADMIN_ROUTES } from './projects-admin.ts'
export type { WireProjectCover, WireProjectSummary } from './summaries.ts'
export {
  mentionedAssets, projectIdOf, toWireOperation, toWireState, type ProjectAsset, type WireHistory, type WireOperation, type WireState,
} from './wire.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The browser API: project state, operation declarations, human operation calls, undo and redo, and the history. */
    dvApi: DvApi
  }
}

/** Configuration of the API plugin. */
export interface Config {
  /** Milliseconds between keep-alive comments on the event stream. */
  keepaliveMs: number
  /** Directory of the user skill library; a filesystem skill provider must also scan it for the skills to load. */
  skillLibraryDir: string
  /** Maximum compressed user skill upload bytes. */
  skillUploadBytes?: number
  /** Maximum uncompressed user skill bundle bytes. */
  skillExtractedBytes?: number
  /** Maximum entries per uploaded skill archive. */
  skillArchiveFiles?: number
}

/** Runtime schema of {@link Config}. */
export const Config: z<Config, Required<Config>> = z.object({
  keepaliveMs: z.number().default(15_000),
  skillLibraryDir: z.string().required(),
  skillUploadBytes: z.natural().min(1).default(8 * 1024 * 1024),
  skillExtractedBytes: z.natural().min(1).default(32 * 1024 * 1024),
  skillArchiveFiles: z.natural().min(1).default(256),
})

/** The path below the web root where the event stream is served. */
export const EVENTS_PATH = '/dv/events'

/** The Fetch route paths, below the Connection's `/api` channel. */
export const ROUTES = {
  projects: '/api/dv/projects',
  untitled: '/api/dv/projects/untitled',
  projectSummaries: '/api/dv/projects/summary',
  state: '/api/dv/state',
  operations: '/api/dv/operations',
  tasks: '/api/dv/tasks',
  operation: '/api/dv/operation',
  operationCheck: '/api/dv/operation/check',
  models: '/api/dv/models',
  undo: '/api/dv/undo',
  redo: '/api/dv/redo',
  acceptStale: '/api/dv/stale/accept',
  history: '/api/dv/history',
} as const

/**
 * The JSON body of a request, or an empty object when the body is absent or not JSON.
 * @param request - the request.
 * @returns the parsed body.
 */
async function bodyOf(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    // A missing or malformed body is reported by the operation as a missing field, not as a transport failure.
    return {}
  }
}

/** The API service. */
export default class DvApi extends Service {
  static inject = ['dvProject', 'dvAssetPool', 'dvCanvasNodes']
  static Config = Config

  /** The transport-independent route handlers. */
  readonly api: ApiHandlers

  private readonly config: Required<Config>
  private readonly userSkills: UserSkillStore

  constructor(ctx: Context, config: Config) {
    super(ctx, 'dvApi')
    this.config = Config(config)
    const services: ApiServices = { project: ctx.dvProject, assets: ctx.dvAssetPool }
    this.api = new ApiHandlers(services)
    const mountedSkillPlugins = new Map<string, () => Promise<void>>()
    const mount = async (owner: Context, path: string, name: string): Promise<void> => {
      const providerName = `user-skills-${name}`
      const plugin = owner.plugin({
        name: providerName,
        inject: SkillFilesystem.inject,
        apply: (child: Context) => SkillFilesystem.apply(child, {
          providerName, includeDefaultRoots: false, customSkillDirs: [path],
        }),
      })
      try { await plugin.await() }
      catch (error) {
        await plugin.dispose()
        throw error
      }
      mountedSkillPlugins.set(name, async () => { await plugin.dispose() })
    }
    this.userSkills = new UserSkillStore(this.config.skillLibraryDir, {
      uploadBytes: this.config.skillUploadBytes,
      extractedBytes: this.config.skillExtractedBytes,
      files: this.config.skillArchiveFiles,
    }, async (name) => {
      if (ctx.get('skills') !== undefined) await skillPlugins.await()
      const registered = await ctx.get('skills')?.list()
      if (registered?.some(skill => skill.name === name) === true) {
        throw new ApiRequestError(409, 'A skill already uses this name; choose a different name', 'skill_exists')
      }
    }, async (path, name) => {
      if (ctx.get('skills') === undefined) throw new Error('Skill registry is unavailable')
      await skillPlugins.await()
      await mount(skillPlugins.ctx, path, name)
    }, async (name) => {
      const unmount = mountedSkillPlugins.get(name)
      mountedSkillPlugins.delete(name)
      await unmount?.()
    })
    const skillPlugins = ctx.inject(['skills'], async (owner) => {
      for (const { path, name } of await this.userSkills.plugins()) await mount(owner, path, name)
    })
    ctx.inject(['connection'], (connected) => {
      for (const route of this.fetchRoutes()) {
        connected.effect(() => {
          const dispose = connected.connection.fetch.register(route)
          return () => { void dispose() }
        }, `dvApi ${route.path}`)
      }
    })
    ctx.inject(['webServer'], (web) => {
      web.effect(() => web.webServer.register({
        kind: 'prefix', path: EVENTS_PATH, handler: (request, response) => { this.serveEvents(web, request, response) },
      }), `dvApi ${EVENTS_PATH}`)
    })
  }

  /** @returns the Fetch routes in path order. */
  fetchRoutes(): ConnectionFetchRoute[] {
    const api = this.api
    const query = (request: Request, name: string): string | null => new URL(request.url).searchParams.get(name)
    const withBody = (run: (body: unknown) => unknown) => async (request: Request): Promise<Response> => {
      const body = await bodyOf(request)
      return answer(() => run(body))
    }
    return [
      ...userSkillRoutes(this.userSkills),
      {
        path: ROUTES.projects, methods: ['GET', 'POST'], requestBody: 'buffered',
        fetch: request => request.method === 'GET'
          ? answer(() => api.listProjects())
          : withBody(body => api.createProject(body))(request),
      },
      { path: ROUTES.untitled, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.untitledFolder(body)) },
      {
        path: ROUTES.projectSummaries, methods: ['GET'], requestBody: 'buffered',
        fetch: request => answer(() => api.listProjectSummaries(query(request, 'project'), query(request, 'timeline'))),
      },
      {
        path: ROUTES.state, methods: ['GET'], requestBody: 'buffered',
        fetch: request => answer(() => api.getState(query(request, 'project'))),
      },
      { path: ROUTES.operations, methods: ['GET'], requestBody: 'buffered', fetch: () => answer(() => api.listOperations()) },
      // The model catalog is optional: without it no task has a label.
      { path: ROUTES.tasks, methods: ['GET'], requestBody: 'buffered', fetch: () => answer(() => this.ctx.get('dvModels')?.taskLabels() ?? {}) },
      { path: ROUTES.operation, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.runOperation(body)) },
      { path: ROUTES.operationCheck, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.checkOperation(body)) },
      { path: ROUTES.models, methods: ['GET'], requestBody: 'buffered', fetch: () => answer(() => this.ctx.get('dvModels')?.catalog() ?? []) },
      { path: ROUTES.undo, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.undo(body)) },
      { path: ROUTES.redo, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.redo(body)) },
      { path: ROUTES.acceptStale, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.acceptStale(body)) },
      { path: ROUTES.history, methods: ['POST'], requestBody: 'buffered', fetch: withBody(body => api.listHistory(body)) },
      ...projectAdminRoutes(this.ctx.dvProject),
      ...assetImportRoutes({ project: this.ctx.dvProject, assets: this.ctx.dvAssetPool }),
    ]
  }

  /**
   * Serve `/dv/events?project=<id>`: refuse requests the Connection rejects, answer the JSON error body of the Fetch
   * routes for a malformed project (400 `invalid_params`) or an unknown one (404 `unknown_project`), else stream the
   * project's changes.
   * @param web - the context that holds the web server, used to look the Connection up.
   * @param request - the HTTP request.
   * @param response - the HTTP response.
   */
  private serveEvents(web: Context, request: IncomingMessage, response: ServerResponse): void {
    const connection = web.get('connection')
    const rejection = connection?.requestRejection({ headers: request.headers })
    if (rejection !== undefined) {
      response.writeHead(rejection).end()
      return
    }
    const url = new URL(String(request.url), 'http://localhost')
    let projectId: ProjectId
    try {
      projectId = requireProject(this.ctx.dvProject, url.searchParams.get('project'))
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error
      const body = JSON.stringify({ error: error.message, code: error.code })
      response.writeHead(error.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(body)
      return
    }
    serveEventStream(projectId, request, response, {
      subscribe: (id, listener) => this.ctx.dvProject.subscribe(id, listener),
      // The model catalog is optional; a stream opened without it carries no `models` event.
      subscribeModels: listener => this.ctx.get('dvModels')?.onChanged(listener) ?? (() => {}),
      keepaliveMs: this.config.keepaliveMs,
    })
  }
}
