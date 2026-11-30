/** Configure a ComfyUI worker URL and upload/manage custom ComfyUI workflows that register directly in the composer. */
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AnalyzedInputCandidate, ComfyAnalyzeResult, ComfyGraph, ComfyModality, ComfySettings, ComfyStatus,
  ComfyWorkflowSummary, ExtraParamBinding, NodeInputTarget, WorkflowBinding,
} from '@dv/comfyui/types'
import { useText } from '@dv/ui-kit/locale.ts'
import css from './comfyui.module.css'

export interface ComfyWorkflowListResponse {
  workflows: ComfyWorkflowSummary[]
  baseUrl: string | null
  disabledWorkflows?: string[]
}

export interface ComfyUiApi {
  status(this: void, baseUrl?: string): Promise<ComfyStatus>
  list(this: void): Promise<ComfyWorkflowListResponse>
  saveSettings(this: void, patch: Partial<ComfySettings>): Promise<{ baseUrl: string; disabledWorkflows: string[] }>
  analyze(this: void, file: File, baseUrl?: string): Promise<ComfyAnalyzeResult>
  save(this: void, graph: ComfyGraph, binding: WorkflowBinding, overwrite?: boolean): Promise<ComfyWorkflowSummary>
  remove(this: void, id: string): Promise<void>
}

export interface ComfyUiPageProps {
  api: ComfyUiApi
}

const MODALITY_LABELS: Readonly<Record<ComfyModality, { zh: string; en: string }>> = {
  video: { zh: '视频', en: 'Video' },
  image: { zh: '图片', en: 'Image' },
  audio: { zh: '音频', en: 'Audio' },
}

function targetKey(target?: NodeInputTarget): string {
  return target === undefined ? '' : `${target.node}::${target.input}`
}

function parseTargetKey(value: string): NodeInputTarget[] | undefined {
  if (!value) return undefined
  const idx = value.indexOf('::')
  if (idx < 0) return undefined
  return [{ node: value.slice(0, idx), input: value.slice(idx + 2) }]
}

function extraParamKey(candidate: AnalyzedInputCandidate): string {
  return `${candidate.input}_${candidate.node}`.toLowerCase().replace(/[^a-z0-9_]+/gu, '_')
}

export function ComfyUiPage({ api }: ComfyUiPageProps) {
  const text = useText()
  const [urlInput, setUrlInput] = useState('')
  const [status, setStatus] = useState<ComfyStatus | null>(null)
  const [workflows, setWorkflows] = useState<ComfyWorkflowSummary[]>([])
  const [disabledWorkflows, setDisabledWorkflows] = useState<string[]>([])
  const [draft, setDraft] = useState<{ analyzed: ComfyAnalyzeResult; binding: WorkflowBinding } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const disabledSet = new Set(disabledWorkflows)

  const applyList = (res: ComfyWorkflowListResponse): void => {
    setWorkflows(res.workflows)
    setDisabledWorkflows(res.disabledWorkflows ?? res.workflows.filter(w => !w.enabled).map(w => w.id))
    if (res.baseUrl !== null) setUrlInput(res.baseUrl)
  }

  useEffect(() => {
    let active = true
    void Promise.all([api.status(), api.list()]).then(
      ([nextStatus, listRes]) => {
        if (!active) return
        setStatus(nextStatus)
        setWorkflows(listRes.workflows)
        setDisabledWorkflows(listRes.disabledWorkflows ?? listRes.workflows.filter(w => !w.enabled).map(w => w.id))
        setUrlInput(listRes.baseUrl ?? nextStatus.baseUrl ?? '')
      },
      (err: unknown) => {
        if (!active) return
        setError(err instanceof Error ? err.message : 'Could not load ComfyUI status.')
      },
    )
    return () => { active = false }
  }, [api])

  const saveWorker = async (): Promise<void> => {
    setPending(true); setError(null); setNotice('')
    try {
      const trimmed = urlInput.trim()
      const checked = await api.status(trimmed)
      setStatus(checked)
      await api.saveSettings({ baseUrl: trimmed })
      applyList(await api.list())
      if (trimmed === '') setNotice(text('已断开 ComfyUI 工作节点。', 'ComfyUI worker disconnected.'))
      else if (checked.reachable) setNotice(text('已保存并连接到 ComfyUI 工作节点。', 'Saved and connected to ComfyUI worker.'))
      else setError(checked.error ?? text('已保存地址，但工作节点当前不可达。', 'Saved URL, but the worker is currently unreachable.'))
    } catch (err) {
      setError(err instanceof Error ? err.message : text('无法保存 ComfyUI 地址。', 'Could not save ComfyUI URL.'))
    } finally {
      setPending(false)
    }
  }

  const handleUpload = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    setPending(true); setError(null); setNotice('')
    try {
      const analyzed = await api.analyze(file, urlInput.trim() || undefined)
      setDraft({ analyzed, binding: analyzed.suggested })
    } catch (err) {
      setError(err instanceof Error ? err.message : text('无法解析工作流文件。', 'Could not analyze workflow file.'))
    } finally {
      setPending(false)
    }
  }

  const onDragOver = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault()
    if (!pending && !dragging) setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault()
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault()
    setDragging(false)
    if (pending) return
    const file = event.dataTransfer.files[0]
    void handleUpload(file)
  }

  const updateDraftBinding = (patch: Partial<WorkflowBinding>): void => {
    setDraft(current => current === null ? null : { ...current, binding: { ...current.binding, ...patch } })
  }

  const toggleExtraInput = (candidate: AnalyzedInputCandidate): void => {
    setDraft((current) => {
      if (current === null) return null
      const entries = Object.entries(current.binding.extra ?? {})
      const existingKey = entries.find(([, spec]) =>
        spec.targets.some(t => t.node === candidate.node && t.input === candidate.input))?.[0]
      const nextExtra: Record<string, ExtraParamBinding> = existingKey !== undefined
        ? Object.fromEntries(entries.filter(([k]) => k !== existingKey))
        : {
          ...current.binding.extra,
          [extraParamKey(candidate)]: {
            type: candidate.valueType,
            description: `${candidate.title ?? candidate.classType} · ${candidate.input}`,
            default: candidate.currentValue as string | number | boolean,
            ...candidate.options === undefined ? {} : { values: candidate.options },
            ...candidate.min === undefined ? {} : { min: candidate.min },
            ...candidate.max === undefined ? {} : { max: candidate.max },
            targets: [{ node: candidate.node, input: candidate.input }],
          },
        }
      const { extra: _removed, ...rest } = current.binding
      const nextBinding: WorkflowBinding = Object.keys(nextExtra).length > 0 ? { ...rest, extra: nextExtra } : rest
      return { ...current, binding: nextBinding }
    })
  }

  const saveDraft = async (): Promise<void> => {
    if (draft === null) return
    setPending(true); setError(null); setNotice('')
    try {
      const saved = await api.save(draft.analyzed.graph, draft.binding)
      setDraft(null)
      applyList(await api.list())
      setNotice(text(`已添加工作流“${saved.displayName}”到聊天选择器。`, `Added "${saved.displayName}" to the chat model picker.`))
    } catch (err) {
      setError(err instanceof Error ? err.message : text('无法保存工作流。', 'Could not save workflow.'))
    } finally {
      setPending(false)
    }
  }

  const toggleEnabled = async (workflow: ComfyWorkflowSummary): Promise<void> => {
    setPending(true); setError(null); setNotice('')
    try {
      const nextDisabled = disabledSet.has(workflow.id)
        ? [...disabledSet].filter(id => id !== workflow.id)
        : [...disabledSet, workflow.id]
      await api.saveSettings({ disabledWorkflows: nextDisabled })
      applyList(await api.list())
    } catch (err) {
      setError(err instanceof Error ? err.message : text('无法更新工作流开关。', 'Could not update workflow setting.'))
    } finally {
      setPending(false)
    }
  }

  const deleteWorkflow = async (workflow: ComfyWorkflowSummary): Promise<void> => {
    setPending(true); setError(null); setNotice('')
    try {
      await api.remove(workflow.id)
      applyList(await api.list())
      setNotice(text(`已删除工作流“${workflow.displayName}”。`, `Deleted "${workflow.displayName}".`))
    } catch (err) {
      setError(err instanceof Error ? err.message : text('无法删除工作流。', 'Could not delete workflow.'))
    } finally {
      setPending(false)
    }
  }

  const userWorkflows = workflows.filter(w => !w.builtIn)
  const builtInWorkflows = workflows.filter(w => w.builtIn)

  const renderRow = (workflow: ComfyWorkflowSummary) => {
    const enabled = !disabledSet.has(workflow.id)
    return <li key={workflow.id} className={css.item}>
      <div className={css.itemInfo}>
        <strong>{workflow.displayName}</strong>
        <p className={css.meta}>{workflow.modality}/{workflow.task}/comfyui/{workflow.id}</p>
        <p>{workflow.description}</p>
      </div>
      <div className={css.actions}>
        <Button variant="outline" disabled={pending} onClick={() => { void toggleEnabled(workflow) }}>
          {enabled ? text('停用', 'Disable') : text('启用', 'Enable')}
        </Button>
        {workflow.builtIn ? null : (
          <Button variant="outline" disabled={pending} onClick={() => { void deleteWorkflow(workflow) }}>
            {text('删除', 'Delete')}
          </Button>
        )}
      </div>
    </li>
  }

  return <section className={css.page} aria-label={text('ComfyUI 工作流', 'ComfyUI workflows')}>
    <header>
      <h2>{text('ComfyUI 工作流', 'ComfyUI workflows')}</h2>
      <p>{text(
        '连接运行中的 ComfyUI 工作节点，并拖放任意 ComfyUI 工作流 JSON（UI 或 API 格式）或 ComfyUI PNG。保存后会自动出现在聊天模型选择器和 dv_models_list 中。',
        'Connect a running ComfyUI worker and drop any ComfyUI workflow JSON (UI or API format) or ComfyUI PNG. Saved workflows appear directly in the chat model picker and dv_models_list.',
      )}</p>
    </header>

    <fieldset disabled={pending} className={css.fields}>
      <label>
        {text('ComfyUI 工作节点地址', 'ComfyUI worker URL')}
        <Input type="url" placeholder="http://127.0.0.1:8188" value={urlInput}
          onChange={(event) => { setUrlInput(event.target.value) }} />
      </label>
      <div className={css.row}>
        <Button variant="primary" onClick={() => { void saveWorker() }}>
          {text('保存并检查连接', 'Save and test connection')}
        </Button>
        {status?.reachable ? (
          <span role="status" className={css.meta}>
            {text(`已连接（${status.deviceCount ?? 0} 个设备）`, `Connected (${status.deviceCount ?? 0} device(s))`)}
          </span>
        ) : null}
      </div>
    </fieldset>

    <div className={css.card}>
      <h3>{text('导入工作流', 'Import workflow')}</h3>
      <p>{text(
        '支持 ComfyUI 保存的普通工作流 JSON（需连接工作节点自动转换）、Export (API) JSON 或 ComfyUI 生成的 PNG 图片。',
        'Supports standard ComfyUI UI workflow JSON (auto-converted via your connected worker), Export (API) JSON, or a ComfyUI-generated PNG.',
      )}</p>
      <div
        className={`${css.dropzone}${dragging ? ` ${css.dropzoneActive}` : ''}${pending ? ` ${css.dropzoneDisabled}` : ''}`}
        data-dragging={dragging ? 'true' : 'false'}
        role="button"
        tabIndex={pending ? -1 : 0}
        aria-label={text('拖放工作流文件或点击选择 (.json / .png)', 'Drop workflow file here or click to browse (.json / .png)')}
        onClick={() => { if (!pending) fileInputRef.current?.click() }}
        onKeyDown={(event) => {
          if (!pending && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            fileInputRef.current?.click()
          }
        }}
        onDragEnter={onDragOver}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <strong>{dragging
          ? text('松开以导入工作流', 'Drop to import workflow')
          : text('拖放 .json 或 ComfyUI .png 文件到此处', 'Drag & drop a .json or ComfyUI .png file here')}</strong>
        <span className={css.meta}>{text('或点击选择文件', 'or click to browse')}</span>
        <input
          ref={fileInputRef}
          className={css.hiddenInput}
          type="file"
          aria-label={text('选择工作流文件 (.json / .png)', 'Choose workflow file (.json / .png)')}
          accept=".json,.png,application/json,image/png"
          disabled={pending}
          onChange={(event) => { void handleUpload(event.target.files?.[0]); event.target.value = '' }}
        />
      </div>

      {draft === null ? null : <div className={css.fields}>
        {draft.analyzed.warnings.length === 0 ? null : (
          <ul className={css.warnings}>{draft.analyzed.warnings.map(w => <li key={w}>{w}</li>)}</ul>
        )}
        <div className={css.badges} aria-label={text('检测到的工作流类型', 'Detected workflow type')}>
          <span className={css.badge}>
            {`${text('类型', 'Modality')}: ${text(MODALITY_LABELS[draft.binding.modality].zh, MODALITY_LABELS[draft.binding.modality].en)}`}
          </span>
          <span className={css.badge}>
            {`${text('任务', 'Task')}: ${draft.binding.task}`}
          </span>
          {draft.binding.inputs.prompt ? (
            <span className={css.badge}>{text('提示词：已自动检测', 'Prompt: auto-detected')}</span>
          ) : null}
          {draft.binding.inputs.seed ? (
            <span className={css.badge}>{text('种子：已自动检测', 'Seed: auto-detected')}</span>
          ) : null}
        </div>
        <label>
          {text('显示名称', 'Display name')}
          <Input value={draft.binding.displayName}
            onChange={(event) => { updateDraftBinding({ displayName: event.target.value }) }} />
        </label>
        <label>
          {text('模型说明（提供给智能体）', 'Description (shown to the agent)')}
          <Input value={draft.binding.description}
            onChange={(event) => { updateDraftBinding({ description: event.target.value }) }} />
        </label>

        <details className={css.advanced} open={draft.analyzed.warnings.length > 0}>
          <summary>{text('高级设置（节点绑定与额外参数）', 'Advanced (node bindings & extra parameters)')}</summary>
          <div className={css.advancedBody}>
            <label>
              {text('工作流 ID（模型别名）', 'Workflow ID (model alias)')}
              <Input value={draft.binding.id}
                onChange={(event) => { updateDraftBinding({ id: event.target.value }) }} />
            </label>
            <label>
              {text('输出节点', 'Output node')}
              <select className={css.select} value={`${draft.binding.output.node}::${draft.binding.output.field}`}
                onChange={(event) => {
                  const [node, field] = event.target.value.split('::')
                  if (node && field) {
                    const matched = draft.analyzed.availableOutputs.find(o => o.node === node && o.field === field)
                    const nextModality = matched?.modality ?? draft.binding.modality
                    const nextTask = nextModality === draft.binding.modality
                      ? draft.binding.task
                      : nextModality === 'video' ? 't2v' : nextModality === 'image' ? 't2i' : 't2a'
                    updateDraftBinding({ output: { node, field }, modality: nextModality, task: nextTask })
                  }
                }}>
                {draft.analyzed.availableOutputs.length > 0
                  ? draft.analyzed.availableOutputs.map(out => (
                    <option key={`${out.node}::${out.field}`} value={`${out.node}::${out.field}`}>
                      {`${out.node} · ${out.title ?? out.classType} (${out.field})`}
                    </option>
                  ))
                  : <option value={`${draft.binding.output.node}::${draft.binding.output.field}`}>
                    {`${draft.binding.output.node} (${draft.binding.output.field})`}
                  </option>}
              </select>
            </label>
            <label>
              {text('提示词输入绑定', 'Prompt input binding')}
              <select className={css.select} value={targetKey(draft.binding.inputs.prompt?.[0])}
                onChange={(event) => {
                  const parsed = parseTargetKey(event.target.value)
                  const { prompt: _prev, ...restInputs } = draft.binding.inputs
                  updateDraftBinding({ inputs: parsed === undefined ? restInputs : { ...restInputs, prompt: parsed } })
                }}>
                <option value="">{text('无', 'None')}</option>
                {draft.analyzed.availableInputs.filter(i => i.valueType === 'string').map(input => (
                  <option key={`${input.node}::${input.input}`} value={`${input.node}::${input.input}`}>
                    {`${input.node} · ${input.title ?? input.classType}.${input.input}`}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {text('随机种子绑定', 'Seed input binding')}
              <select className={css.select} value={targetKey(draft.binding.inputs.seed?.[0])}
                onChange={(event) => {
                  const parsed = parseTargetKey(event.target.value)
                  const { seed: _prev, ...restInputs } = draft.binding.inputs
                  updateDraftBinding({ inputs: parsed === undefined ? restInputs : { ...restInputs, seed: parsed } })
                }}>
                <option value="">{text('无', 'None')}</option>
                {draft.analyzed.availableInputs.filter(i => i.valueType === 'integer' || i.valueType === 'number').map(input => (
                  <option key={`${input.node}::${input.input}`} value={`${input.node}::${input.input}`}>
                    {`${input.node} · ${input.title ?? input.classType}.${input.input}`}
                  </option>
                ))}
              </select>
            </label>
            {draft.analyzed.availableInputs.length === 0 ? null : (
              <div>
                <p className={css.meta}>{text('额外暴露给智能体的参数 (extra)', 'Additional parameters to expose to the agent (extra)')}</p>
                <div className={css.extras}>
                  {draft.analyzed.availableInputs.map((candidate) => {
                    const checked = Object.values(draft.binding.extra ?? {}).some(spec =>
                      spec.targets.some(t => t.node === candidate.node && t.input === candidate.input))
                    return <label key={`${candidate.node}::${candidate.input}`} className={css.extraRow}>
                      <input type="checkbox" checked={checked} onChange={() => { toggleExtraInput(candidate) }} />
                      <span>{`${candidate.node} · ${candidate.title ?? candidate.classType}.${candidate.input} (${candidate.valueType})`}</span>
                    </label>
                  })}
                </div>
              </div>
            )}
          </div>
        </details>

        <div className={css.row}>
          <Button variant="primary" disabled={pending} onClick={() => { void saveDraft() }}>
            {text('保存并添加到聊天选择器', 'Save and add to composer')}
          </Button>
          <Button variant="outline" disabled={pending} onClick={() => { setDraft(null) }}>
            {text('取消', 'Cancel')}
          </Button>
        </div>
      </div>}
    </div>

    {notice ? <p role="status">{notice}</p> : null}
    {error !== null ? <p role="alert">{error}</p> : null}

    <h3>{text('你的工作流', 'Your workflows')}</h3>
    {userWorkflows.length === 0
      ? <p>{text('尚未上传自定义工作流。', 'No custom workflows uploaded yet.')}</p>
      : <ul className={css.list} aria-label={text('你的工作流', 'Your workflows')}>{userWorkflows.map(renderRow)}</ul>}

    <h3>{text('内置工作流', 'Built-in workflows')}</h3>
    <ul className={css.list} aria-label={text('内置工作流', 'Built-in workflows')}>{builtInWorkflows.map(renderRow)}</ul>
  </section>
}
