/**
 * The Asset pool component of DreamVerse as the `dvAssetPool` Cordis service: every image, video, audio and text file
 * of a project, addressed by the SHA-256 of its bytes and never changed after it is written.
 *
 * Each project keeps its assets in its own folder, so a copy of the folder holds the whole project:
 *
 * ```
 * <folder>/.dreamverse/assets/objects/<sha256>   the bytes, written once
 * <folder>/.dreamverse/assets/index.jsonl        one `Asset` line per asset, appended on import, replayed at first read
 * ```
 *
 * Two identical files in one project become one asset; the same bytes in two projects are two files with one ID. The
 * service registers itself as Project's asset store, and four operations:
 * - `asset.import`: a file on this machine, or base64 bytes, becomes an asset; with `place`, it also goes on the canvas;
 *   an image or video gets its pixel size and duration from `dvFfmpeg` the first time a record imports it;
 * - `asset.grab_still`: one frame of a video becomes a PNG still, through `dvFfmpeg`;
 * - `asset.cut_segment`: the part of a video between two times becomes a re-encoded MP4 video with its sound, through
 *   `dvFfmpeg`;
 * - `asset.place`: assets go on the canvas as `asset` nodes; it exists while the canvas service `dvCanvasNodes` of
 *   `@dv/canvas` is loaded, and `canvas.node_remove` of that service takes an asset node off the canvas again, with
 *   the asset left in the pool;
 * - `asset.placeholder`: an empty `blank` node that takes one image, video or audio file; an `asset.import` whose
 *   `based_on` is the node's record fills it and makes it an `asset` node, and the import refuses a file of another
 *   media type; a generation whose `based_on` is the node's record fills it as well and gives it the generation's kind.
 *   It exists while `dvCanvasNodes` is loaded.
 *
 * `dvProject` turns each operation into its agent tool (`dv_asset_import`, `dv_asset_grab_still`,
 * `dv_asset_cut_segment`, `dv_asset_place`, `dv_asset_placeholder`). The service registers with `dvCanvasNodes` that a
 * finished import with `place` and each placement make `asset` nodes, and each finished placeholder a blank node; the
 * `proj` slice's `created_by` names the record that created each asset. While the DSH web server is mounted, the service
 * serves `GET` and `HEAD /dv/assets/<AssetId>`, with byte ranges.
 *
 * @module @dv/asset-pool
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import type {} from '@dv/canvas'
import { FfmpegError } from '@dv/ffmpeg'
import type {} from '@dv/ffmpeg'
import { ProjectError, type AssetId, type OperationContext, type OperationResult, type OperationSpec, type ProjectId, type RecordId } from '@dv/project'
import { PROJECT_DIR } from '@dv/project/folder'
import parseRange from 'range-parser'
import { importedAssets, placeable } from './imports.ts'
import type { Asset, StillAt } from './types.ts'

export { importedAssets, placeable } from './imports.ts'
export type { Asset } from './types.ts'
/** The SHA-256 hex digest of an asset's bytes; defined by `@dv/project`. */
export type { AssetId } from '@dv/project'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Asset pool component: the content-addressed asset store and its operations. */
    dvAssetPool: DvAssetPool
  }
}

/** `dvAssetPool` plugin configuration. */
export interface Config {
  /** Base of the asset URLs that the agent and chat cards show, such as a tunnel origin; empty keeps them relative. */
  publicBaseUrl: string
}

/** Loader validation. */
export const Config: z<Config> = z.object({
  publicBaseUrl: z.string().default(''),
})

const ASSETS_DIR = 'assets'
const INDEX_FILE = 'index.jsonl'
const OBJECTS_DIR = 'objects'
const ROUTE_PREFIX = '/dv/assets'
const FILE_ROUTE = /^\/dv\/assets\/([0-9a-f]{64})$/
/** The `Cache-Control` of an asset file: its bytes never change under its ID, and no proxy or server may encode them. */
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable, no-transform'
/** The headers of a plain-text error answer. */
const PLAIN_TEXT = { 'content-type': 'text/plain; charset=utf-8' }
/** One suffix range (`-<length>`) of a `bytes=` value, with the `bytes=` or comma before it. */
const SUFFIX_RANGE = /(^bytes=|,)\s*-\s*(\d+)\s*(?=,|$)/gi
/** The file name of a grabbed still inside the operation's scratch directory. */
const STILL_FILE = 'still.png'
/** The file name of a cut segment inside the operation's scratch directory. */
const SEGMENT_FILE = 'segment.mp4'

/** What `importAsset` takes besides the bytes: the media type, the display name, and what the importer knows. */
type ImportMeta = Parameters<OperationContext['importAsset']>[1]

/**
 * The still position a caller asked for: `first`, `last`, a number of seconds, or a numeric string; anything else
 * means the last frame.
 * @param value - the raw `at` param.
 * @returns the position.
 */
function stillAt(value: unknown): StillAt {
  if (value === 'first' || value === 'last') return value
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string') {
    const seconds = Number(value.trim())
    if (value.trim().length > 0 && Number.isFinite(seconds) && seconds >= 0) return seconds
  }
  return 'last'
}

/**
 * The ffmpeg command lines that read a video's last frame, in the order to try them: an input seek just before the
 * video stream's end, then a full decode where every frame overwrites the output so the last one survives. The seek
 * uses the video stream's duration because rendered takes carry an audio track that runs past the last video frame,
 * and a seek relative to the container duration lands after it and writes nothing.
 * @param videoDurationSec - the video stream's duration, or null when ffprobe reported none.
 * @returns the argument lists, each with `{{in:0}}` and `{{out:still.png}}` placeholders.
 */
function lastFrameAttempts(videoDurationSec: number | null): string[][] {
  const out = `{{out:${STILL_FILE}}}`
  const attempts: string[][] = []
  if (videoDurationSec !== null && Number.isFinite(videoDurationSec) && videoDurationSec > 0) {
    attempts.push(['ffmpeg', '-y', '-loglevel', 'error', '-ss', String(Math.max(0, videoDurationSec - 0.1)), '-i', '{{in:0}}', '-update', '1', out])
  }
  attempts.push(['ffmpeg', '-y', '-loglevel', 'error', '-i', '{{in:0}}', '-an', '-update', '1', out])
  return attempts
}

/**
 * A params field as text, or the fallback when it is absent or not a string.
 * @param value - the field.
 * @param fallback - the text for anything else.
 * @returns the text.
 */
/** The media types of the files an empty asset node takes. */
const PLACEHOLDER_MEDIA = ['image', 'video', 'audio'] as const

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/** The content-addressed asset store, its route, its operations, and the canvas placements. */
export default class DvAssetPool extends Service {
  static inject = ['dvProject', 'dvFfmpeg']
  static Config = Config

  /** The `.dreamverse/assets/` directory of each project folder read so far → the assets its index holds. */
  private readonly folders = new Map<string, Map<AssetId, Asset>>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'dvAssetPool')
    // Project checks input assets, imports operation outputs, and describes outputs to the agent through the pool.
    ctx.effect(() => ctx.dvProject.registerAssetStore({
      has: asset => this.has(asset),
      get: asset => this.get(asset),
      read: asset => this.read(asset),
      url: asset => this.url(asset),
      importAsset: (project, source, meta, createdBy) => this.importAsset(project, source, meta, createdBy),
    }), 'dvAssetPool asset store')
    ctx.effect(() => ctx.dvProject.registerComponent('asset'), 'dvAssetPool component')
    for (const spec of [this.importOperation(), this.grabStillOperation(), this.cutSegmentOperation()]) {
      ctx.effect(() => ctx.dvProject.registerOperation(spec), `dvAssetPool ${spec.name}`)
    }
    // Assets go on the canvas as nodes of the canvas's node list, so the placements exist while the canvas is loaded.
    ctx.inject(['dvCanvasNodes'], (canvas) => {
      canvas.effect(() => canvas.dvCanvasNodes.registerMaker({
        operations: ['asset.import'], kind: 'asset', column: 0, makes: record => record.params['place'] === true && record.status === 'done',
      }), 'dvAssetPool canvas imports')
      canvas.effect(() => canvas.dvCanvasNodes.registerPlacement({ place: 'asset.place', kind: 'asset', column: 0 }),
        'dvAssetPool canvas placements')
      canvas.effect(() => canvas.dvProject.registerOperation(this.placeOperation()), 'dvAssetPool asset.place')
      canvas.effect(() => canvas.dvCanvasNodes.registerMaker({
        operations: ['asset.placeholder'], kind: 'blank', column: 0, blank: true, makes: record => record.status === 'done',
      }), 'dvAssetPool canvas placeholders')
      canvas.effect(() => canvas.dvProject.registerOperation(this.placeholderOperation()), 'dvAssetPool asset.placeholder')
    })
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: (request, response) => this.serveFile(request, response),
      }), 'dvAssetPool /dv/assets route')
    })
  }

  /**
   * Store bytes, or a file's bytes, once in a project's folder; importing identical content into the same project again
   * returns the existing ID and keeps the first asset's name and creator.
   * @param project - the project whose folder receives the bytes.
   * @param source - the bytes, or the path of a file to copy in.
   * @param meta - the media type, the display name, and the duration and pixel size when known.
   * @param createdBy - the record that created the asset; null outside any record.
   * @returns the asset ID.
   * @throws ProjectError `unknown_project`, before anything is written, for an unknown project, also a registered folder
   * without `.dreamverse/records.jsonl`.
   */
  importAsset(project: ProjectId, source: Uint8Array | { path: string }, meta: ImportMeta, createdBy: RecordId | null): AssetId {
    const dir = this.assetsDir(project)
    const bytes = source instanceof Uint8Array ? source : readFileSync(source.path)
    const id = brandString<AssetId>(createHash('sha256').update(bytes).digest('hex'))
    if (this.folder(dir).has(id)) return id
    mkdirSync(join(dir, OBJECTS_DIR), { recursive: true })
    const objectPath = join(dir, OBJECTS_DIR, id)
    // Write beside the final name and rename, so a crash never leaves a half-written object under its hash.
    const partial = `${objectPath}.partial`
    writeFileSync(partial, bytes)
    renameSync(partial, objectPath)
    const asset: Asset = {
      id,
      mime: meta.mime,
      name: meta.name,
      size_bytes: bytes.byteLength,
      created_by: createdBy,
      created_at: new Date().toISOString(),
      width: meta.width ?? null,
      height: meta.height ?? null,
      duration_sec: meta.durationSec ?? null,
    }
    this.append(dir, asset)
    return id
  }

  /**
   * @param project - a project.
   * @returns the `.dreamverse/assets/` directory of its folder; throws `unknown_project`.
   */
  private assetsDir(project: ProjectId): string {
    return join(this.ctx.dvProject.openProject(project).path, PROJECT_DIR, ASSETS_DIR)
  }

  /**
   * Append an entry to a folder's `index.jsonl` (the last line of an ID wins at replay) and keep it in memory.
   * @param dir - a `.dreamverse/assets/` directory.
   * @param asset - the entry.
   */
  private append(dir: string, asset: Asset): void {
    appendFileSync(join(dir, INDEX_FILE), `${JSON.stringify(asset)}\n`)
    this.folder(dir).set(asset.id, asset)
  }

  /**
   * The assets of one `.dreamverse/assets/` directory, replayed from its `index.jsonl` at first use; a line whose object
   * file is missing is skipped.
   * @param dir - the directory.
   * @returns asset ID → entry.
   */
  private folder(dir: string): Map<AssetId, Asset> {
    const known = this.folders.get(dir)
    if (known !== undefined) return known
    const assets = new Map<AssetId, Asset>()
    const indexPath = join(dir, INDEX_FILE)
    if (existsSync(indexPath)) {
      for (const line of readFileSync(indexPath, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        const asset = JSON.parse(line) as Asset
        if (existsSync(join(dir, OBJECTS_DIR, asset.id))) assets.set(asset.id, asset)
      }
    }
    this.folders.set(dir, assets)
    return assets
  }

  /**
   * Find the folder that stores an asset among the folders read so far; on a miss, read the folders of the projects
   * not read yet, such as a folder registered after start, and look once more.
   * @param id - an asset ID.
   * @returns the `.dreamverse/assets/` directory and the entry, or undefined.
   */
  private locate(id: AssetId): { dir: string; asset: Asset } | undefined {
    const find = (): { dir: string; asset: Asset } | undefined => {
      for (const [dir, assets] of this.folders) {
        const asset = assets.get(id)
        if (asset !== undefined) return { dir, asset }
      }
      return undefined
    }
    const found = find()
    if (found !== undefined) return found
    const unread = this.ctx.dvProject.listProjects().map(info => join(info.path, PROJECT_DIR, ASSETS_DIR))
      .filter(dir => !this.folders.has(dir))
    for (const dir of unread) this.folder(dir)
    return unread.length === 0 ? undefined : find()
  }

  /**
   * @param asset - an asset ID.
   * @returns the folder and entry of an asset the pool holds.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold.
   */
  private require(asset: AssetId): { dir: string; asset: Asset } {
    const found = this.locate(asset)
    if (found === undefined) throw new ProjectError('unknown_asset', `Asset '${asset}' is not in the asset pool.`)
    return found
  }

  /**
   * Fill the media facts an asset entry of one folder does not know yet: append the updated entry to the folder's
   * `index.jsonl` and keep it in memory. Facts the entry already holds stay as they are.
   * @param dir - the `.dreamverse/assets/` directory that holds the asset.
   * @param current - the folder's entry.
   * @param media - the pixel size and the duration, each null when unknown.
   */
  private describe(dir: string, current: Asset, media: { width: number | null; height: number | null; durationSec: number | null }): void {
    const next: Asset = {
      ...current,
      width: current.width ?? media.width,
      height: current.height ?? media.height,
      duration_sec: current.duration_sec ?? media.durationSec,
    }
    if (next.width === current.width && next.height === current.height && next.duration_sec === current.duration_sec) return
    this.append(dir, next)
  }

  /**
   * @param asset - an asset ID.
   * @returns whether the folder of a project holds it.
   */
  has(asset: AssetId): boolean {
    return this.locate(asset) !== undefined
  }

  /**
   * @param asset - an asset ID.
   * @returns the asset.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold.
   */
  get(asset: AssetId): Asset {
    return this.require(asset).asset
  }

  /**
   * Whether an asset holds sound: an audio file always, a video when ffprobe finds an audio stream, and any other asset
   * never. The first read of a video probes the file and appends the answer to the `index.jsonl` of the folder that
   * holds it, so later reads and restarts reuse it.
   * @param asset - an asset ID.
   * @returns true when the asset holds sound.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold; FfmpegError when ffprobe cannot read the
   * video.
   */
  async hasAudio(asset: AssetId): Promise<boolean> {
    const mediaType = this.mediaType(asset)
    if (mediaType !== 'video') return mediaType === 'audio'
    const { dir, asset: entry } = this.require(asset)
    if (entry.has_audio !== undefined) return entry.has_audio
    const hasAudio = (await this.ctx.dvFfmpeg.probe(join(dir, OBJECTS_DIR, asset))).hasAudio
    this.append(dir, { ...entry, has_audio: hasAudio })
    return hasAudio
  }

  /**
   * @param asset - an asset ID.
   * @returns the top-level type of the asset's MIME type: `video` for `video/mp4`.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold.
   */
  mediaType(asset: AssetId): string {
    return this.get(asset).mime.split('/')[0] as string
  }

  /**
   * @param asset - an asset ID.
   * @returns the absolute path of the stored bytes.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold.
   */
  path(asset: AssetId): string {
    return join(this.require(asset).dir, OBJECTS_DIR, asset)
  }

  /**
   * @param asset - an asset ID.
   * @returns the stored bytes.
   * @throws ProjectError `unknown_asset` for an asset the pool does not hold.
   */
  read(asset: AssetId): Buffer {
    return readFileSync(this.path(asset))
  }

  /**
   * @param asset - an asset ID.
   * @returns the URL of its bytes under the configured public base.
   */
  url(asset: AssetId): string {
    return `${this.config.publicBaseUrl.replace(/\/+$/, '')}${ROUTE_PREFIX}/${asset}`
  }

  /**
   * Write one frame of a video as a PNG file into a directory; the caller imports it.
   * @param video - a video asset.
   * @param at - the first frame, the last frame, or a time in seconds.
   * @param dir - an existing directory, such as an operation's `scratchDir`.
   * @returns the absolute path of the PNG.
   * @throws FfmpegError when ffmpeg cannot read the video or writes no frame.
   */
  async grabStill(video: AssetId, at: StillAt, dir: string): Promise<string> {
    const input = this.path(video)
    const ffmpeg = this.ctx.dvFfmpeg
    if (at !== 'last') {
      const seek = at === 'first' ? [] : ['-ss', String(at)]
      const argv = ['ffmpeg', '-y', '-loglevel', 'error', ...seek, '-i', '{{in:0}}', '-frames:v', '1', `{{out:${STILL_FILE}}}`]
      return (await ffmpeg.run({ argv, inputs: [input], outputs: [STILL_FILE], dir })).outputs[0] as string
    }
    // A fragmented MP4 from a streaming backend has no reliable duration in its header, so each attempt is tried in
    // turn until one writes a frame.
    const probed = await ffmpeg.probe(input)
    let failure = new FfmpegError('No attempt to read the last frame ran.', '')
    for (const argv of lastFrameAttempts(probed.videoDurationSec ?? probed.durationSec)) {
      try {
        return (await ffmpeg.run({ argv, inputs: [input], outputs: [STILL_FILE], dir })).outputs[0] as string
      } catch (error: unknown) {
        if (!(error instanceof FfmpegError)) throw error
        failure = error
      }
    }
    throw failure
  }

  /** The `asset.import` operation. */
  private importOperation(): OperationSpec {
    return {
      name: 'asset.import',
      component: 'asset',
      version: '1',
      description: 'Bring a file into the asset pool: a path on this machine, or base64 bytes. Returns the asset ID to reference later.',
      inputs: {},
      params: {
        path: { type: 'string', description: 'Absolute path of the file to import.' },
        base64: { type: 'string', description: 'The file bytes as base64, when there is no path.' },
        mime: { type: 'string', required: true, description: 'Media type, such as image/png or video/mp4.' },
        name: { type: 'string', description: 'Display name; defaults to the file name.' },
        place: { type: 'boolean', description: 'Also put the asset on the canvas.' },
      },
      outputs: [{ role: 'asset', type: 'any' }],
      deterministic: true,
      resource: 'none',
      summarize: record => `imported ${text(record.params['name'], basename(text(record.params['path'], 'bytes')))}`,
      precondition: (request): Promise<void> => {
        // An import that fills an empty asset node takes only a file of the node's media type.
        if (request.based_on === undefined || request.based_on === null) return Promise.resolve()
        const base = this.ctx.dvProject.getRecord(request.project, request.based_on)
        const media = text(base.params['media'])
        const mime = text(request.params['mime'])
        if (base.operation === 'asset.placeholder' && !mime.startsWith(`${media}/`)) {
          throw new ProjectError('invalid_params', `This node takes ${/^[aeiou]/.test(media) ? 'an' : 'a'} ${media} file; `
            + `${text(request.params['name'], 'the file')} is ${mime}.`)
        }
        return Promise.resolve()
      },
      execute: async (context): Promise<OperationResult> => {
        const path = text(context.params['path'])
        const base64 = text(context.params['base64'])
        if (path === '' && base64 === '') throw new Error('asset.import needs `path` or `base64`.')
        const asset = context.importAsset(path === '' ? Buffer.from(base64, 'base64') : { path }, {
          mime: text(context.params['mime']),
          name: text(context.params['name'], path === '' ? 'imported' : basename(path)),
        })
        // The import route and chat images store the bytes before this record runs, so the probe runs here for them too.
        await this.probeMedia(this.assetsDir(context.project), asset)
        return { outputs: [asset] }
      },
    }
  }

  /**
   * The `asset.place` operation: put assets on the canvas, an asset the project imported anywhere in its history or one
   * a record of the current state made. A call whose assets are all on the canvas already is refused before any record.
   * @returns the operation spec.
   */
  private placeOperation(): OperationSpec {
    return {
      name: 'asset.place',
      component: 'asset',
      version: '1',
      description: 'Put assets of the project on the canvas, where the user sees each one as a node. An asset the project imported '
        + 'anywhere in its history can go on the canvas, and an asset a step of the current state made.',
      inputs: { asset: { type: 'any', required: true, many: true, description: 'The assets to put on the canvas.' } },
      params: {},
      outputs: [],
      deterministic: false,
      resource: 'none',
      summarize: record => `placed ${String(record.inputs.length)} asset(s) on the canvas`,
      precondition: (request, state): Promise<void> => {
        const assets = request.inputs.flatMap(input => input.role === 'asset' && 'asset' in input.ref ? [input.ref.asset] : [])
        // An asset counts as on the canvas while any node holds it, as its placed asset or an output of any version.
        const placed = state.components.canvas.assets
        // The records are read only when an asset was not created by a record of the current state.
        const imported = assets.every(asset => asset in state.components.proj.created_by)
          ? new Map<AssetId, unknown>()
          : importedAssets(this.ctx.dvProject.listRecords(request.project))
        const missing = assets.filter(asset => !placeable(state, imported, asset))
        if (missing.length > 0) {
          throw new ProjectError('invalid_inputs', `Asset ${missing.join(', ')} is neither an import of this project nor made by a step of its current state.`)
        }
        if (assets.every(asset => placed[asset] !== undefined)) throw new ProjectError('invalid_params', 'Every asset is already on the canvas.')
        return Promise.resolve()
      },
      execute: (): Promise<OperationResult> => Promise.resolve({ outputs: [] }),
    }
  }

  /**
   * The `asset.placeholder` operation: an empty blank node for one file of a media type. The node takes the file as its
   * next version through an `asset.import` or a generation whose `based_on` is this record.
   * @returns the operation spec.
   */
  private placeholderOperation(): OperationSpec {
    return {
      name: 'asset.placeholder',
      component: 'asset',
      version: '1',
      description: 'Put an empty node on the canvas that the user fills with one image, video or audio file, uploaded or '
        + 'generated into it. Use it when the user asks for an empty node.',
      inputs: {},
      params: {
        media: { type: 'string', enum: PLACEHOLDER_MEDIA, required: true, description: 'The type of file the node takes.' },
      },
      outputs: [],
      deterministic: false,
      resource: 'none',
      summarize: record => `added an empty ${text(record.params['media'])} node to the canvas`,
      execute: (): Promise<OperationResult> => Promise.resolve({ outputs: [] }),
    }
  }

  /**
   * Read the pixel size and duration of an image or video, or the duration of an audio file, that a project folder's
   * entry does not know yet, and store them with {@link DvAssetPool.describe}. ffprobe reads the header; a video whose
   * header has no duration (a WebM file that a browser recorded) is decoded to measure it, and so is an audio file whose
   * header has none. An audio file's size stays unknown. A failure leaves the facts unknown and does not fail the import.
   * @param dir - the `.dreamverse/assets/` directory of the importing project.
   * @param id - an asset that the directory holds.
   */
  private async probeMedia(dir: string, id: AssetId): Promise<void> {
    const asset = this.folder(dir).get(id) as Asset
    const mediaType = asset.mime.split('/')[0]
    if (mediaType !== 'video' && mediaType !== 'image' && mediaType !== 'audio') return
    if (mediaType === 'audio' ? asset.duration_sec !== null : asset.width !== null && asset.height !== null && (mediaType !== 'video' || asset.duration_sec !== null)) return
    try {
      const file = join(dir, OBJECTS_DIR, id)
      const probed = await this.ctx.dvFfmpeg.probe(file)
      if (mediaType === 'audio') {
        // An audio file's video stream is its cover picture, so its size is not stored.
        this.describe(dir, asset, { width: null, height: null, durationSec: probed.durationSec ?? await this.decodedDuration(file, '0:a:0') })
        return
      }
      const durationSec = mediaType === 'video' ? probed.videoDurationSec ?? probed.durationSec ?? await this.decodedDuration(file, '0:v:0') : null
      this.describe(dir, asset, { width: probed.width, height: probed.height, durationSec })
    } catch (error) {
      this.ctx.logger('dvAssetPool').warn('could not read the media facts of asset %s: %s', id, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Decode one stream of a media file and read the last progress time ffmpeg reports.
   * @param file - a video or audio file.
   * @param stream - the ffmpeg stream specifier to decode: `0:v:0` for a video's first video stream, `0:a:0` for an audio
   * file's first audio stream.
   * @returns the duration in seconds, or null when ffmpeg reports none.
   */
  private async decodedDuration(file: string, stream: '0:v:0' | '0:a:0'): Promise<number | null> {
    const result = await this.ctx.dvFfmpeg.run({
      argv: ['ffmpeg', '-v', 'error', '-i', '{{in:0}}', '-map', stream, '-f', 'null', '-progress', 'pipe:1', '-'],
      inputs: [file], outputs: [], dir: tmpdir(),
    })
    const times = [...result.stdout.matchAll(/^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)$/gm)]
    const last = times.at(-1)
    if (last === undefined) return null
    const seconds = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null
  }

  /** The `asset.grab_still` operation. */
  private grabStillOperation(): OperationSpec {
    return {
      name: 'asset.grab_still',
      component: 'asset',
      version: '1',
      description: 'Grab one frame of a video as a PNG still, to look at it or to use it as a reference.',
      inputs: { video: { type: 'video', required: true, description: 'The video.' } },
      params: {
        at: {
          oneOf: [{ type: 'string' }, { type: 'number' }],
          description: "'first', 'last', or a time in seconds (a number, or a numeric string such as '6.3'); default last.",
        },
      },
      outputs: [{ role: 'still', type: 'image' }],
      deterministic: true,
      resource: 'cpu',
      summarize: record => `still at ${String(stillAt(record.params['at']))}`,
      execute: async (context): Promise<OperationResult> => {
        const video = context.inputs.find(input => input.role === 'video')?.resolved_asset
        if (video === undefined || video === null) throw new Error('Input "video" is required.')
        const still = await this.grabStill(video, stillAt(context.params['at']), context.scratchDir)
        return { outputs: [context.importAsset({ path: still }, { mime: 'image/png', name: STILL_FILE })] }
      },
    }
  }

  /**
   * The `asset.cut_segment` operation: ffmpeg seeks after `-i` and re-encodes, so the segment starts and ends on the
   * exact frames; the audio stream is kept. A call whose times are not `0 <= in_sec < out_sec` is refused before any
   * record, and a range that holds no video frame fails the record without importing a file.
   * @returns the operation spec.
   */
  private cutSegmentOperation(): OperationSpec {
    return {
      name: 'asset.cut_segment',
      component: 'asset',
      version: '1',
      description: 'Cut the part of a video between two times into a new video asset with its sound, for example to use it as a reference.',
      inputs: { video: { type: 'video', required: true, description: 'The video.' } },
      params: {
        in_sec: { type: 'number', required: true, description: 'Where the segment starts, in seconds from the video\'s start.' },
        out_sec: { type: 'number', required: true, description: 'Where the segment ends, in seconds from the video\'s start; after in_sec.' },
      },
      outputs: [{ role: 'segment', type: 'video' }],
      deterministic: true,
      resource: 'cpu',
      summarize: record => `segment ${String(record.params['in_sec'])}–${String(record.params['out_sec'])} s`,
      precondition: (request): Promise<void> => {
        const inSec = Number(request.params['in_sec'])
        const outSec = Number(request.params['out_sec'])
        if (inSec < 0) throw new ProjectError('invalid_params', `The in point ${String(inSec)}s is before the video's start.`)
        if (outSec <= inSec) throw new ProjectError('invalid_params', `The out point ${String(outSec)}s is not after the in point ${String(inSec)}s.`)
        return Promise.resolve()
      },
      execute: async (context): Promise<OperationResult> => {
        const video = context.inputs.find(input => input.role === 'video')?.resolved_asset
        if (video === undefined || video === null) throw new Error('Input "video" is required.')
        const inSec = Number(context.params['in_sec'])
        const outSec = Number(context.params['out_sec'])
        // The seek comes after `-i` so the decoder reads the frames before the cut and the cut lands on the exact frame.
        const segment = (await this.ctx.dvFfmpeg.run({
          argv: [
            'ffmpeg', '-y', '-loglevel', 'error', '-i', '{{in:0}}', '-ss', String(inSec), '-to', String(outSec),
            '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', `{{out:${SEGMENT_FILE}}}`,
          ],
          inputs: [this.path(video)], outputs: [SEGMENT_FILE], dir: context.scratchDir,
        })).outputs[0] as string
        // ffmpeg writes a file without streams when the range starts after the video's end.
        const probed = await this.ctx.dvFfmpeg.probe(segment)
        if (probed.width === null || probed.height === null) throw new Error(`The video has no frame between ${String(inSec)}s and ${String(outSec)}s.`)
        const durationSec = probed.videoDurationSec ?? probed.durationSec
        return {
          outputs: [context.importAsset({ path: segment }, {
            mime: 'video/mp4', name: SEGMENT_FILE, width: probed.width, height: probed.height, ...durationSec === null ? {} : { durationSec },
          })],
        }
      },
    }
  }

  /**
   * Answer `GET` and `HEAD /dv/assets/<AssetId>` with the file, its media type and the asset ID as a strong ETag; other
   * paths and methods under the prefix are 404. An `If-None-Match` that lists the ETag or `*` gets 304 without opening
   * the file. A file that cannot be opened or whose size cannot be read is logged, closed, and gets 404 when it is
   * missing and 500 otherwise. A client that goes away before the file opens gets no answer, and the file closes. The
   * size comes from the open file, and the byte ranges of a GET follow {@link requestedRange}: one range gets 206 with
   * those bytes, an unsatisfiable `Range` gets 416, and every other request gets the whole file (200). A read that
   * fails after the headers is logged and cuts the body off. `Cache-Control: no-transform` keeps the web server's
   * compression off, so every answer under one ETag carries the file's own bytes.
   */
  private async serveFile(request: IncomingMessage, response: ServerResponse): Promise<void> {
    /* v8 ignore next -- Node sets `url` on every request it parses. */
    const url = new URL(request.url ?? '/', 'http://localhost')
    const match = FILE_ROUTE.exec(url.pathname)
    const found = match === null ? undefined : this.locate(brandString<AssetId>(String(match[1])))
    if ((request.method !== 'GET' && request.method !== 'HEAD') || found === undefined) {
      response.writeHead(404, PLAIN_TEXT).end('Not found')
      return
    }
    const { asset } = found
    const etag = `"${asset.id}"`
    if (listsEtag(request.headers['if-none-match'], etag)) {
      response.writeHead(304, { etag, 'cache-control': ASSET_CACHE_CONTROL }).end()
      return
    }
    const logger = this.ctx.logger('dvAssetPool')
    let file: FileHandle | undefined
    let size: number
    try {
      file = await open(join(found.dir, OBJECTS_DIR, asset.id))
      size = (await file.stat()).size
    } catch (error) {
      await file?.close()
      logger.warn('could not open the file of asset %s: %s', asset.id, String(error))
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      response.writeHead(missing ? 404 : 500, PLAIN_TEXT).end(missing ? 'Not found' : 'Could not read the file')
      return
    }
    let streaming = false
    try {
      // A client that went away while the file was opening gets nothing; pipeline throws on a destroyed response.
      if (response.destroyed) return
      const range = requestedRange(request, etag, size)
      if (range === 'unsatisfiable') {
        response.writeHead(416, { 'content-range': `bytes */${String(size)}` }).end()
        return
      }
      const { start, end } = range ?? { start: 0, end: size - 1 }
      response.writeHead(range === null ? 200 : 206, {
        'content-type': asset.mime,
        'content-length': String(end - start + 1),
        ...range === null ? {} : { 'content-range': `bytes ${String(start)}-${String(end)}/${String(size)}` },
        'accept-ranges': 'bytes',
        etag,
        'cache-control': ASSET_CACHE_CONTROL,
      })
      if (request.method === 'HEAD' || size === 0) {
        response.end()
        return
      }
      streaming = true
      // The stream closes the file when it ends or when pipeline destroys it.
      pipeline(file.createReadStream({ start, end }), response, (error) => {
        // A premature close is the client going away; other errors are reads that failed after the headers.
        if (error instanceof Error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          logger.warn('could not read the file of asset %s: %s', asset.id, String(error))
        }
      })
    } finally {
      if (!streaming) await file.close()
    }
  }
}

/**
 * Whether an `If-None-Match` value lists an ETag or `*`, compared weakly as RFC 9110 section 13.1.3 asks.
 * @param header - the `If-None-Match` value, if the request has one.
 * @param etag - the file's ETag.
 * @returns true when the client already holds the file.
 */
function listsEtag(header: string | undefined, etag: string): boolean {
  return header !== undefined && header.split(',').some((tag) => {
    const trimmed = tag.trim()
    return trimmed === '*' || trimmed.replace(/^W\//, '') === etag
  })
}

/**
 * The one byte range of a file that a request asks for, read with `range-parser`; overlapping or adjacent ranges merge
 * into one, and a suffix longer than the file asks for the whole file, as RFC 9110 section 14.1.2 says.
 * @param request - the request, with its method and its `Range` and `If-Range` headers.
 * @param etag - the file's ETag.
 * @param size - the file's size in bytes.
 * @returns the first and last byte, the last one cut to the file's end; `'unsatisfiable'` when no range lies inside the
 *   file, which `range-parser` also says of a range whose last byte comes before its first; null for the whole file: a
 *   HEAD, no `Range` header, a unit other than `bytes` (in any case), a malformed value, ranges that stay apart after
 *   merging, an `If-Range` other than `etag`, or an empty file.
 */
function requestedRange(request: IncomingMessage, etag: string, size: number): parseRange.Range | 'unsatisfiable' | null {
  const header = request.headers.range
  const ifRange = request.headers['if-range']
  if (request.method !== 'GET' || header === undefined || !/^bytes=/i.test(header) || (ifRange !== undefined && ifRange !== etag) || size === 0) {
    return null
  }
  // range-parser refuses a suffix longer than the file, so such a suffix is rewritten to start at byte 0.
  const clamped = header.replace(SUFFIX_RANGE, (part: string, lead: string, length: string) => Number(length) > size ? `${lead}0-` : part)
  const ranges = parseRange(size, clamped, { combine: true })
  if (ranges === -1) return 'unsatisfiable'
  return ranges === -2 || ranges.length !== 1 ? null : ranges[0] as parseRange.Range
}
