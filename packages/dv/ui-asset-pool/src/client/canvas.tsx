/**
 * The canvas node types of assets and of blank nodes, their card and editor bodies, and the node creators of blank
 * nodes. The host's node list has one `asset` node per asset on the canvas: a node that `asset.place` made shows its
 * placed asset, and a node that a finished `asset.import` with `place` made shows the imported asset. A node that
 * `asset.placeholder` made is a `blank` node of one media type: an upload of a file of that type fills it and makes it
 * an `asset` node, and a generation of that media type fills it and makes it a node of the generation's kind. A click
 * on a selected blank node opens its editor, which offers the upload and the `dv.prompt` composer of the media type's
 * generation, and a canvas link into a blank node stages an input of that generation.
 *
 * @module @dv/ui-asset-pool/canvas
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent as ReactDragEvent, ReactNode } from 'react'
import type { InjectFace, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CardHost, NodeCreator, NodeType, NodeView, TypeEntry } from '@dv/ui-canvas/contract'
import type { PromptCall, PromptHost } from '@dv/ui-composer/contract'
import type { DvClient } from '@dv/ui-kit/api.ts'
import { CARD_SURFACE, mediaSizing, WIDE_RATIO } from '@dv/ui-kit/frame.ts'
import { pickText, useText } from '@dv/ui-kit/locale.ts'
import { playerBox } from '@dv/ui-kit/player-box.ts'
import { withStagedInputs } from '@dv/ui-kit/references.ts'
import type { WireModelEntry, WireOperation } from '@dv/ui-kit/types.ts'
import type {} from '@dv/ui-media/contract'

const ID = '@dv/ui-asset-pool'

/** The operation of blank nodes. */
const BLANK_OPERATION = 'asset.placeholder'

/** The media types of blank nodes, in menu order. */
type BlankMedia = 'image' | 'video' | 'audio'
const BLANK_MEDIA: readonly BlankMedia[] = ['image', 'video', 'audio']

/**
 * The copy of each media type of blank nodes: the canvas menu entry, the node's title, its upload button, the heading of its
 * editor's composer, and the note of an editor whose media type has no generation.
 */
const BLANK_WORDING: Record<BlankMedia, Record<'item' | 'title' | 'upload' | 'generate' | 'none', () => string>> = {
  image: {
    item: () => pickText('图片', 'Image'), title: () => pickText('空白图片', 'Empty image'), upload: () => pickText('上传图片', 'Upload image'),
    generate: () => pickText('或者生成图片', 'Or generate an image'), none: () => pickText('没有可用的图片模型。', 'No image model is available.'),
  },
  video: {
    item: () => pickText('视频', 'Video'), title: () => pickText('空白视频', 'Empty video'), upload: () => pickText('上传视频', 'Upload video'),
    generate: () => pickText('或者生成视频', 'Or generate a video'), none: () => pickText('没有可用的视频模型。', 'No video model is available.'),
  },
  audio: {
    item: () => pickText('音频', 'Audio'), title: () => pickText('空白音频', 'Empty audio'), upload: () => pickText('上传音频', 'Upload audio'),
    generate: () => pickText('或者生成音频', 'Or generate audio'), none: () => pickText('没有可用的音频模型。', 'No audio model is available.'),
  },
}

/**
 * The media type of a blank node's version, or null for a version of another operation.
 * @param record - the version.
 * @returns the media type.
 */
function blankMediaOf(record: { operation?: string; params: Record<string, unknown> }): BlankMedia | null {
  const media = record.params['media']
  return record.operation === BLANK_OPERATION ? BLANK_MEDIA.find(each => each === media) ?? null : null
}

/**
 * The generation of a media type: the declared operation whose first output is of that type and that takes a catalog
 * model in its `modality` and `model` params, such as `image.generate` for images and `shot.render` for videos.
 * @param operations - the declared operations.
 * @param media - the media type.
 * @returns the operation, or undefined while none is declared.
 */
export function generationOf(operations: readonly WireOperation[], media: BlankMedia): WireOperation | undefined {
  return operations.find(operation => operation.outputs[0]?.type === media
    && operation.params['modality'] !== undefined && operation.params['model'] !== undefined)
}

/**
 * Whether a catalog entry's schema lists every role among the inputs its model takes.
 * @param entry - the entry.
 * @param roles - the input roles.
 * @returns true when the schema's `inputs` names each role.
 */
function takesRoles(entry: WireModelEntry, roles: readonly string[]): boolean {
  const schema = entry.schema
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false
  const inputs: unknown = new Map(Object.entries(schema)).get('inputs')
  return inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs) && roles.every(role => Object.hasOwn(inputs, role))
}

/**
 * The model that a blank node's composer starts with: with staged inputs, the first installed catalog entry of the media
 * type whose schema takes every staged role; else, and without staged inputs, the first installed entry of the media
 * type whose task takes no references (`t2i`, `t2v`, `t2a`…), else the first installed entry of the media type.
 * @param models - the model catalog.
 * @param media - the media type.
 * @param roles - the roles of the staged inputs.
 * @returns the entry, or undefined when the catalog has none of the media type.
 */
export function startingModel(
  models: readonly WireModelEntry[], media: BlankMedia, roles: readonly string[] = [],
): WireModelEntry | undefined {
  const usable = models.filter(entry => entry.modality === media && entry.runtime?.installed !== false)
  const fitting = roles.length === 0 ? undefined : usable.find(entry => takesRoles(entry, roles))
  return fitting ?? usable.find(entry => entry.task.startsWith('t2')) ?? usable[0]
}

/** The canvas menu entries of blank image, video and audio nodes, after the text node's entry. */
export const assetCreators: readonly NodeCreator[] = BLANK_MEDIA.map((media, index) => ({
  id: `${ID}:${media}`,
  label: BLANK_WORDING[media].item,
  order: 20 + index,
  request: () => ({ operation: BLANK_OPERATION, params: { media }, intent: `add an empty ${media} node` }),
  linkOperation: operations => generationOf(operations, media)?.name,
}))

/** The asset node type. */
export const assetNodeType: NodeType = {
  id: ID,
  type: 'asset',
  label: () => pickText('素材', 'Asset'),
  color: 'var(--dv-node-6)',
  entry({ node, record, state }): TypeEntry {
    const assetId = node.asset ?? record.outputs[0] ?? ''
    const asset = state.assets.find(each => each.id === assetId)
    const seconds = asset?.duration_sec ?? null
    return {
      title: asset?.name ?? assetId, assets: [assetId], sizing: mediaSizing(asset, WIDE_RATIO, 0),
      ...seconds === null ? {} : { meta: `${seconds.toFixed(1)}s` }, ...node.asset === undefined ? {} : { ref: { kind: 'asset', id: assetId } },
    }
  },
}

/** The blank node type, whose selected nodes open their editor on a click. */
export const blankNodeType: NodeType = {
  id: ID,
  type: 'blank',
  label: () => pickText('空白节点', 'Blank node'),
  color: 'var(--dv-node-6)',
  opensOnClick: true,
  linkOperation: ({ record }, operations) => {
    const media = blankMediaOf(record)
    return media === null ? undefined : generationOf(operations, media)?.name
  },
  entry({ record }): TypeEntry {
    const media = blankMediaOf(record)
    return {
      title: media === null ? pickText('空白节点', 'Blank node') : BLANK_WORDING[media].title(), assets: [], sizing: mediaSizing(undefined, WIDE_RATIO, 0),
      ...media === null ? {} : { emptyMedia: media },
    }
  },
}

const frame: CSSProperties = { display: 'flex', width: '100%', height: '100%', overflow: 'hidden' }
const blankFrame: CSSProperties = {
  ...CARD_SURFACE, ...frame, flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8,
  border: '1px dashed var(--dv-line-strong)', borderRadius: 'var(--dv-radius-lg)',
}
const uploadButton: CSSProperties = {
  height: 28, padding: '0 12px', border: 'none', borderRadius: 'var(--dv-radius-md)', background: 'var(--dv-accent-soft)',
  color: 'var(--dv-accent-text)', fontFamily: 'inherit', fontSize: 12, cursor: 'pointer',
}
const player: CSSProperties = { display: 'flex', borderRadius: 'var(--dv-radius-lg)', overflow: 'hidden', background: 'var(--dv-media-bg)' }
const composerHead: CSSProperties = { display: 'block', fontSize: 12, lineHeight: '16px', fontWeight: 500, color: 'var(--dv-text-2)', margin: '12px 0 4px' }
const note: CSSProperties = { margin: '12px 0 0', fontSize: 12, color: 'var(--dv-text-3)' }

/**
 * The upload area of a blank node: an upload button whose file chooser takes files of the node's media type, and a
 * drop target for one such file. The file becomes the node's next version through `host.importInto`.
 * @param props - the node, its media type, and the host.
 * @returns the element.
 */
function EmptyAsset({ node, media, host }: { node: NodeView; media: BlankMedia; host: Pick<CardHost, 'importInto'> }): ReactNode {
  const input = useRef<HTMLInputElement | null>(null)
  const accepts = (event: ReactDragEvent): boolean => event.dataTransfer.types.includes('Files')
  return (
    <div
      style={blankFrame} data-testid="dv-empty-asset"
      onDragOver={(event) => { if (accepts(event)) { event.preventDefault(); event.stopPropagation() } }}
      onDrop={(event) => {
        const file = event.dataTransfer.files[0]
        if (!accepts(event) || file === undefined) return
        // The file fills this node instead of the canvas importing it as a node of its own.
        event.preventDefault()
        event.stopPropagation()
        host.importInto(node.record.id, file)
      }}
    >
      <button
        type="button" style={uploadButton} onPointerDown={(event) => { event.stopPropagation() }}
        onClick={() => { input.current?.click() }}
      >
        {BLANK_WORDING[media].upload()}
      </button>
      <input
        ref={input} type="file" accept={`${media}/*`} hidden tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file !== undefined) host.importInto(node.record.id, file)
        }}
      />
    </div>
  )
}

/**
 * The card body of an asset node: the asset through `dv.media`, filling the frame, playing while the node is selected
 * with its editor closed when it is a video. An image or a video of known size shows bare; any other asset, such as an
 * audio waveform or a file card, and a missing asset sit on the card surface.
 * @param props - the node, its assets, whether it is selected, and the Factory renderer.
 * @returns the element.
 */
export function AssetCard({ node, assets, selected, renderFactorySlot }: PropsRuntime<'dv.canvas.card'> & PropsRenderFactories): ReactNode {
  const asset = node.assets.map(id => assets[id]).find(each => each !== undefined)
  const bare = asset !== undefined && asset.width !== null && asset.height !== null
  return <div style={{ ...bare ? {} : CARD_SURFACE, ...frame }}>{asset === undefined ? null : renderFactorySlot('dv.media', { asset, purpose: 'card', play: selected })}</div>
}

/**
 * The editor body of an asset node: the asset at purpose 'player'.
 * @param props - the node, the state, and the Factory renderer.
 * @returns the element.
 */
export function AssetEditor({ node, state, renderFactorySlot }: PropsRuntime<'dv.canvas.editor'> & PropsRenderFactories): ReactNode {
  const asset = state.assets.find(each => each.id === node.assets[0])
  return asset === undefined ? null : <div style={{ ...player, ...playerBox(asset, 360) }}>{renderFactorySlot('dv.media', { asset, purpose: 'player' })}</div>
}

/**
 * The card body of a blank node: its upload area.
 * @param props - the node and the host.
 * @returns the element.
 */
export function BlankCard({ node, host }: PropsRuntime<'dv.canvas.card'>): ReactNode {
  const media = blankMediaOf(node.record)
  return media === null ? <div style={blankFrame} /> : <EmptyAsset node={node} media={media} host={host} />
}

/** What the asset pool injects into a blank node's editor: the API client that reads the model catalog. */
export interface BlankEditorInjected {
  client: Pick<DvClient, 'listModels'>
}

/**
 * The editor body of a blank node: its upload area, and under it the `dv.prompt` composer of the media type's
 * generation ({@link generationOf}), which starts with no prompt and the {@link startingModel} of the catalog, and whose
 * model chip lists the catalog's models of the media type. A send runs the edited call with the blank node's record as
 * `based_on`, so the generated take fills this node; once it appears the canvas closes the editor and selects the
 * node, and the composer shows a refused request's error. Inputs that canvas links staged for the node join the call,
 * and the composer then starts with a model that takes their roles. Without a declared generation of the media type, a
 * note says that no model is available.
 * @param props - the node, the state, the operations, the editor host, the API client, and the Factory renderer.
 * @returns the element.
 */
export function BlankEditor(props: PropsRuntime<'dv.canvas.editor'> & PropsRenderFactories & InjectFace<BlankEditorInjected>): ReactNode {
  const { node, state, operations, host, staged, client, renderFactorySlot } = props
  const pick = useText()
  const media = blankMediaOf(node.record)
  const operation = media === null ? undefined : generationOf(operations, media)
  const generation = operation?.name
  const [models, setModels] = useState<readonly WireModelEntry[] | null>(null)
  useEffect(() => {
    if (generation === undefined) return
    const abort = new AbortController()
    // A failed read starts the composer with no model; its model chip stays empty.
    client.listModels(abort.signal).then(setModels, () => { if (!abort.signal.aborted) setModels([]) })
    return () => { abort.abort() }
  }, [client, generation])
  // The composer starts over whenever the text of its call changes: when the catalog, the operation or the staged inputs do.
  const call = useMemo((): PromptCall | null => {
    if (generation === undefined || media === null || models === null) return null
    const entry = startingModel(models, media, [...new Set(staged.map(input => input.role))])
    const model = entry === undefined
      ? { modality: media }
      : { modality: entry.modality, task: entry.task, provider: entry.provider, model: entry.model }
    return { operation: generation, params: { ...model, prompt: '' }, inputs: withStagedInputs([], staged, operation) }
  }, [generation, operation, media, models, staged])
  if (media === null) return null
  const promptHost: PromptHost = {
    pickAssets: (chosen, done) => { host.pickAssets(chosen, { versions: true }, done) },
    importFiles: files => host.importFiles(files),
    preview: (asset, opener) => { host.preview(asset, opener) },
    openNode: (nodeId) => { host.openNode(nodeId) },
  }
  const generate = (edited: PromptCall): Promise<void> => host.rerun({
    operation: edited.operation, inputs: [...edited.inputs], params: { ...edited.params }, based_on: node.record.id,
    intent: pick(`在画布上为 ${node.title} 生成内容`, `Generate into ${node.title} from the canvas`),
  })
  return (
    <div>
      <div style={{ ...player, width: 360, height: 120 }}><EmptyAsset node={node} media={media} host={host} /></div>
      {generation === undefined
        ? <p role="note" style={note}>{BLANK_WORDING[media].none()}</p>
        : (
          <div data-testid="dv-blank-generate">
            <span style={composerHead}>{BLANK_WORDING[media].generate()}</span>
            {call === null
              ? null
              : renderFactorySlot('dv.prompt', {
                projectId: state.project.id, draftId: node.record.id, state, operations, readOnly: false, surface: 'canvas', host: promptHost,
                onSubmit: generate, call,
              })}
          </div>
        )}
    </div>
  )
}
