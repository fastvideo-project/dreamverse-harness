/**
 * The editor body of a generation node at one version, which the canvas renders in the node's editor: its first output through
 * `dv.media` at purpose 'loop' behind the take's preview as the poster, the failure reason of a failed take, its model
 * and generation task (the task's label in `GET /api/dv/tasks`, else its name), and the `dv.prompt` composer over the
 * take's call when `GET /api/dv/operations` declares its operation: the references, the prompt, the parameters and
 * the send. A send reruns the take's operation as edited, with the take as `based_on`, so the new version joins the
 * same node; once it appears the canvas closes the editor and selects the node, and the composer shows a refused
 * request's error. Inputs that canvas links staged for the node (`EditorOwner.staged`) join the call. The composer's
 * host opens the canvas's asset picker with the versioned items, imports uploaded files as canvas imports, opens the
 * preview of an asset, and opens the editor of a versioned item's node over this one. A kind's extra section, when it
 * declares one, follows the composer, and may replace the prompt of the call that the composer edits.
 *
 * @module @dv/ui-generation/TakeEditor
 */
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@dv/ui-canvas/contract'
import type { PromptCall, PromptHost } from '@dv/ui-composer/contract'
import { useText } from '@dv/ui-kit/locale.ts'
import { playerBox } from '@dv/ui-kit/player-box.ts'
import { requestInputsOf, withStagedInputs } from '@dv/ui-kit/references.ts'
import { taskLabel } from '@dv/ui-kit/tool-labels.ts'
import type {} from '@dv/ui-media/contract'
import type { GenerationInjected } from './loaded.ts'

/** What the kit injects into a take editor: the task label source, and the kind's extra section. */
export interface TakeEditorInjected {
  hooks: Pick<GenerationInjected['hooks'], 'taskLabels'>
  /** The section a generation kind adds under the composer, such as the verification of a shot's video; default none. */
  section?: TakeSection
}

/** The take editor's composed props. */
export type TakeEditorProps = PropsRuntime<'dv.canvas.editor'> & PropsRenderFactories & InjectFace<TakeEditorInjected>

/**
 * What the take editor lends a kind's extra section: the take, the state, the operations, the canvas host, the Factory
 * renderer, the composer's prompt, and its replacement.
 */
export type TakeSectionProps = Pick<TakeEditorProps, 'node' | 'state' | 'operations' | 'host' | 'renderFactorySlot'> & {
  /**
   * The `prompt` param of the call that the composer was lent: the replacement, else the take's own; null without one.
   * Edits typed into the composer since do not change it.
   */
  prompt: string | null
  /**
   * Lend the composer the take's call with this `prompt` param in place of the take's own; the composer starts over from
   * that call, without any unsent draft, and sends nothing. The replacement lasts while the editor shows this take.
   */
  replacePrompt: (prompt: string) => void
}

/** A section that a generation kind adds under the composer of its take editor; rendered as a component, so it may use hooks. */
export type TakeSection = (props: TakeSectionProps) => ReactNode

const label: CSSProperties = { display: 'block', fontSize: 12, lineHeight: '16px', fontWeight: 500, color: 'var(--dv-text-2)', margin: '12px 0 4px' }
const player: CSSProperties = { display: 'flex', borderRadius: 'var(--dv-radius-lg)', overflow: 'hidden', background: 'var(--dv-media-bg)' }

/**
 * The editor body.
 * @param props - the take, the state, the operations, the canvas host, the label hooks, and the Factory renderer.
 * @returns the element.
 */
export function TakeEditor(props: TakeEditorProps): ReactNode {
  const { node, state, operations, host, staged, renderFactorySlot, section: Section } = props
  const pick = useText()
  // The prompt that a section lent the composer in place of the take's own, numbered so that each replacement starts a
  // new composer under its own draft id, which no unsent draft of an earlier composer shares.
  const [replaced, setReplaced] = useState<{ record: string; prompt: string; serial: number } | null>(null)
  const taskLabels = props.useTaskLabels(value => value)
  const record = node.record
  const ownPrompt = typeof record.params['prompt'] === 'string' ? record.params['prompt'] : null
  const replacement = replaced?.record === record.id ? replaced : null
  const lentPrompt = replacement === null ? ownPrompt : replacement.prompt
  const operation = operations.find(candidate => candidate.name === record.operation)
  const declared = operation !== undefined
  const model = typeof record.params['model'] === 'string' ? record.params['model'] : ''
  const task = typeof record.params['task'] === 'string' ? record.params['task'] : ''
  const failure = record.error?.message || null
  const shown = state.assets.find(asset => asset.id === node.assets[0])
  const promptHost: PromptHost = {
    pickAssets: (chosen, done) => { host.pickAssets(chosen, { versions: true }, done) },
    importFiles: files => host.importFiles(files),
    preview: (asset, opener) => { host.preview(asset, opener) },
    openNode: (nodeId) => { host.openNode(nodeId) },
  }
  // The composer shows a refused rerun under itself.
  const rerun = (call: PromptCall): Promise<void> => host.rerun({
    operation: call.operation, inputs: [...call.inputs], params: { ...call.params }, based_on: record.id,
    intent: pick(`在画布上生成 ${node.title} 的新版本`, `Generate a new version of ${node.title} from the canvas`),
  })
  return (
    <div>
      {shown === undefined ? null : <div style={{ ...player, ...playerBox(shown, 360) }} data-testid="dv-take-player">{renderFactorySlot('dv.media', { asset: shown, purpose: 'loop', ...node.preview === undefined ? {} : { poster: node.preview } })}</div>}
      {failure === null
        ? null
        : <p role="note" style={{ margin: 0, padding: '8px 12px', borderRadius: 'var(--dv-radius-md)', background: 'var(--dv-danger-soft)', color: 'var(--dv-danger)' }}>{pick(`失败原因：${failure}`, `Failure reason: ${failure}`)}</p>}
      <span style={label}>{pick('模型和生成方式', 'Model and mode')}</span>
      <span data-testid="dv-canvas-render-mode">{`${model} · ${pick(...taskLabel(task, taskLabels))}`}</span>
      {declared
        ? (
          <div style={{ marginTop: 12 }} key={replacement === null ? 'own' : `replaced:${String(replacement.serial)}`}>
            {renderFactorySlot('dv.prompt', {
              projectId: state.project.id, draftId: replacement === null ? record.id : `${record.id}:replaced:${String(replacement.serial)}`, state, operations, readOnly: false, surface: 'canvas', host: promptHost, onSubmit: rerun,
              call: {
                operation: record.operation, inputs: withStagedInputs(requestInputsOf(record), staged, operation),
                params: replacement === null ? record.params : { ...record.params, prompt: replacement.prompt },
              },
            })}
          </div>
        )
        : null}
      {Section === undefined
        ? null
        : (
          <Section
            node={node} state={state} operations={operations} host={host} renderFactorySlot={renderFactorySlot} prompt={lentPrompt}
            replacePrompt={(prompt) => { setReplaced(current => ({ record: record.id, prompt, serial: (current?.serial ?? 0) + 1 })) }}
          />
        )}
    </div>
  )
}
