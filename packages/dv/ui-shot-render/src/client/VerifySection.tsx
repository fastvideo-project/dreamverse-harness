/**
 * The verification section of a shot's editor: under the composer, headed 片段验证 / Clip verification, a 验证片段 /
 * Verify clip button, which reads 重新验证 / Verify again once the video has a verification, runs `inspect.verify`
 * on the shown take's video, and the newest `inspect.verify` record of that video shows below it: running, its failure, or the
 * count of each verdict, where the checks came from (reused from an earlier verification, or made by this one), the
 * checks not met or unsure, and a 查看详情 / Details button. The details cover the whole editor panel, the nearest
 * positioned ancestor of the section, as a second page with a 返回 / Back button that Escape also presses: the frame
 * picture the model saw, where the checks came from, a folded 问题检查 / Check review that lists what the model's review
 * of the checks changed (removed, rewritten, split, moved to the sound checks, or added, each with its reason; 问题没有修改
 * / No check changed when the review kept them all), one row per visual check with its verdict and evidence, and the
 * sound checks that frames cannot answer. The section shows nothing while `GET /api/dv/operations` does not declare
 * `inspect.verify` or the take has no video.
 *
 * @module @dv/ui-shot-render/VerifySection
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type {} from '@dv/ui-canvas/contract'
import type { TakeSectionProps } from '@dv/ui-generation/generation-kit.tsx'
import { assetUrl } from '@dv/ui-kit/api.ts'
import { useText } from '@dv/ui-kit/locale.ts'
import type { ProjectRecord } from '@dv/ui-kit/types.ts'
import { FoldArrow, foldButton } from './FoldArrow.tsx'
import { PromptDiff } from './PromptDiff.tsx'

/** The operation that checks the take's video against its prompt. */
export const VERIFY = 'inspect.verify'
/** The operation that rewrites the prompt of a verification that found a check not met or unsure. */
export const IMPROVE = 'inspect.improve_prompt'

/** One visual check of an `inspect.verify` report. */
interface Check {
  check: string
  verdict: 'met' | 'not_met' | 'unsure'
  evidence: string
}

/** What the review of the checks did to one check. */
type ReviewKind = 'removed' | 'rewritten' | 'split' | 'moved_to_audio' | 'added'

/** One change of the review: the check as it was, or the added check; the checks that replace it; and why. */
interface ReviewChange {
  kind: ReviewKind
  check: string
  into: string[]
  reason: string
}

/** The fields of an `inspect.verify` report that the section shows. */
interface VerifyReport {
  /** The verification whose checks this one reused; null when it made its own. */
  checks_from: string | null
  /** What the review changed; null for a report from before the review existed. */
  review: ReviewChange[] | null
  checks: Check[]
  audio_checks: string[]
  met: number
  not_met: number
  unsure: number
}

const heading: CSSProperties = { display: 'block', fontSize: 12, lineHeight: '16px', fontWeight: 500, color: 'var(--dv-text-2)', marginTop: 16, marginBottom: 4 }
const button: CSSProperties = {
  padding: '6px 14px', border: 'none', borderRadius: 'var(--dv-radius-md)', background: 'var(--dv-accent-soft)', color: 'var(--dv-accent-text)', cursor: 'pointer', font: 'inherit',
}
const note: CSSProperties = { margin: '8px 0 0', padding: '8px 12px', borderRadius: 'var(--dv-radius-md)' }
const VERDICT_STYLE: Record<Check['verdict'], CSSProperties> = {
  met: { color: 'var(--dv-ok)', background: 'var(--dv-ok-soft)' },
  not_met: { color: 'var(--dv-danger)', background: 'var(--dv-danger-soft)' },
  unsure: { color: 'var(--dv-text-2)', background: 'var(--dv-surface-2)' },
}

const row: CSSProperties = { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '2px 8px', alignItems: 'start' }
const badge: CSSProperties = { padding: '0 6px', borderRadius: 'var(--dv-radius-sm)', fontSize: 12, lineHeight: '20px', whiteSpace: 'nowrap' }

const VERDICTS: ReadonlySet<unknown> = new Set<Check['verdict']>(['met', 'not_met', 'unsure'])
const REVIEW_KINDS: ReadonlySet<unknown> = new Set<ReviewKind>(['removed', 'rewritten', 'split', 'moved_to_audio', 'added'])

/**
 * The strings of a decoded JSON array, or null when it is not an array of strings.
 * @param value - the value.
 * @returns the strings.
 */
function stringsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const strings = value.filter((entry): entry is string => typeof entry === 'string')
  return strings.length === value.length ? strings : null
}

/**
 * One change of a decoded report's `review_changes`, or null when a field is missing or of another JSON type.
 * @param value - one entry.
 * @returns the change.
 */
function changeOf(value: unknown): ReviewChange | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, check, into, reason } = value as Record<string, unknown>
  const replacements = stringsOf(into)
  if (!REVIEW_KINDS.has(kind) || typeof check !== 'string' || replacements === null || typeof reason !== 'string') return null
  return { kind: kind as ReviewKind, check, into: replacements, reason }
}

/**
 * One visual check of a decoded report, or null when a field is missing or of another JSON type.
 * @param value - one entry of the report's `checks`.
 * @returns the check.
 */
function checkOf(value: unknown): Check | null {
  if (typeof value !== 'object' || value === null) return null
  const fields = value as Record<string, unknown>
  const { check, verdict, evidence } = fields
  if (typeof check !== 'string' || !VERDICTS.has(verdict) || typeof evidence !== 'string') return null
  return { check, verdict: verdict as Check['verdict'], evidence }
}

/**
 * The report of a finished `inspect.verify` record, read from the record's JSON, or null when it lacks a field the
 * section shows.
 * @param record - the record.
 * @returns the report.
 */
function reportOf(record: ProjectRecord): VerifyReport | null {
  const report = record.report
  if (report === undefined) return null
  const { checks, audio_checks: audio, met, not_met: notMet, unsure } = report
  if (!Array.isArray(checks) || !Array.isArray(audio) || typeof met !== 'number' || typeof notMet !== 'number' || typeof unsure !== 'number') return null
  const parsed = checks.map(checkOf)
  const audioChecks = stringsOf(audio)
  const changes = report['review_changes']
  const from = report['checks_from']
  const review = changes === undefined ? null : Array.isArray(changes) ? changes.map(changeOf) : [null]
  if (parsed.some(check => check === null) || audioChecks === null || review?.some(change => change === null) === true) return null
  return {
    checks_from: typeof from === 'string' ? from : null,
    review: review === null ? null : review.filter((change): change is ReviewChange => change !== null),
    checks: parsed.filter((check): check is Check => check !== null), audio_checks: audioChecks, met, not_met: notMet, unsure,
  }
}

/**
 * The new prompt of a finished `inspect.improve_prompt` record, read from the record's JSON, or null when a field is
 * missing or of another JSON type.
 * @param record - the record.
 * @returns the prompt and its changes.
 */
function improvedOf(record: ProjectRecord): { prompt: string; changes: string[] } | null {
  const prompt = record.report?.['prompt']
  const changes = record.report?.['changes']
  if (typeof prompt !== 'string' || !Array.isArray(changes)) return null
  return { prompt, changes: changes.filter((change): change is string => typeof change === 'string') }
}

/**
 * The section.
 * @param props - the take, the state, the operations, the canvas host, the Factory renderer, and the replacement of
 *   the composer's prompt.
 * @returns the element, or null while verification is unavailable for the take.
 */
export function VerifySection(props: TakeSectionProps): ReactNode {
  const { node, state, operations, host, replacePrompt } = props
  const pick = useText()
  // The improve record whose prompt is open, and the one whose prompt went to the composer.
  const [opened, setOpened] = useState<string | null>(null)
  const [handed, setHanded] = useState<string | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  // The details take focus once, when they open, and keep the canvas's Escape from closing the whole editor wherever
  // focus is. The listener sits on the document, so a media preview above the details, whose listener on the window
  // stops the key, closes first.
  const focusOnOpen = useCallback((element: HTMLButtonElement | null) => { element?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    if (!detailsOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setDetailsOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [detailsOpen])
  const record = node.record
  const videoIndex = record.outputs.findIndex(id => state.assets.find(asset => asset.id === id)?.mime.startsWith('video/') === true)
  const video = record.outputs[videoIndex]
  if (video === undefined || !operations.some(operation => operation.name === VERIFY)) return null
  const latest = state.components.proj.records
    .filter(candidate => candidate.operation === VERIFY && candidate.inputs.some(input => input.resolved_asset === video))
    .at(-1)
  const busy = latest?.status === 'pending' || latest?.status === 'running'
  const verdictWord: Record<Check['verdict'], string> = { met: pick('符合', 'Met'), not_met: pick('不符合', 'Not met'), unsure: pick('看不出', 'Unsure') }
  const reviewWord: Record<ReviewKind, string> = {
    removed: pick('删掉', 'Removed'), rewritten: pick('改写', 'Rewritten'), split: pick('拆分', 'Split'),
    moved_to_audio: pick('移到声音', 'Moved to sound'), added: pick('补充', 'Added'),
  }
  // The canvas never sets fresh_checks: the operation reuses the checks of an earlier verification of the same prompt.
  const verify = (): void => {
    host.run({
      operation: VERIFY, inputs: [{ role: 'video', ref: `${record.id}#${String(videoIndex)}` }], params: {},
      intent: pick(`在画布上验证 ${node.title} 是否符合 prompt`, `Verify that ${node.title} matches its prompt from the canvas`),
    })
  }
  const report = latest?.status === 'done' ? reportOf(latest) : null
  const reusedAt = report?.checks_from === null || report === null
    ? undefined
    : state.components.proj.records.find(candidate => candidate.id === report.checks_from)?.created_at
  const source = report === null
    ? ''
    : report.checks_from === null
      ? pick(`这次新生成了 ${String(report.checks.length)} 个问题`, `This verification made ${String(report.checks.length)} new checks`)
      : reusedAt === undefined
        ? pick('问题沿用自之前的验证', 'Checks reused from an earlier verification')
        : pick(`问题沿用自 ${new Date(reusedAt).toLocaleString()} 的验证`, `Checks reused from the verification of ${new Date(reusedAt).toLocaleString()}`)
  const sourceLine = <p data-testid="dv-verify-source" style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--dv-text-2)' }}>{source}</p>
  const frames = latest?.status === 'done' ? latest.outputs[0] : undefined
  const improvable = report !== null && report.not_met + report.unsure > 0 && operations.some(operation => operation.name === IMPROVE)
  const improving = latest === undefined
    ? undefined
    : state.components.proj.records.filter(candidate => candidate.operation === IMPROVE && candidate.params['verification'] === latest.id).at(-1)
  const improveBusy = improving?.status === 'pending' || improving?.status === 'running'
  const improved = improving?.status === 'done' ? improvedOf(improving) : null
  const improve = (verification: string): void => {
    host.run({
      operation: IMPROVE, params: { verification },
      intent: pick(`在画布上根据验证结果优化 ${node.title} 的 prompt`, `Improve the prompt of ${node.title} from its verification on the canvas`),
    })
  }
  // Each count follows a dot in its verdict's colour: green met, red not met, grey unsure.
  const count = (color: string, text: string): ReactNode => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: color }} />
      {text}
    </span>
  )
  const counts = report === null
    ? null
    : (
      <span data-testid="dv-verify-counts" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
        {count('var(--dv-ok)', pick(`${String(report.met)} 项符合`, `${String(report.met)} met`))}
        {count('var(--dv-danger)', pick(`${String(report.not_met)} 项不符合`, `${String(report.not_met)} not met`))}
        {count('var(--dv-text-3)', pick(`${String(report.unsure)} 项看不出`, `${String(report.unsure)} unsure`))}
      </span>
    )
  const missed = report === null ? [] : report.checks.filter(check => check.verdict !== 'met')
  // The summary lists the checks without their evidence; the details list every check with it.
  const checkRow = (evidence: boolean): ((check: Check, index: number) => ReactNode) => (check: Check, index: number): ReactNode => (
    <li key={index} data-verdict={check.verdict} style={row}>
      <span style={{ ...VERDICT_STYLE[check.verdict], ...badge }}>{verdictWord[check.verdict]}</span>
      <span>{check.check}</span>
      {!evidence || check.evidence === '' ? null : <span style={{ gridColumn: 2, fontSize: 12, color: 'var(--dv-text-2)' }}>{check.evidence}</span>}
    </li>
  )
  const failed = (message: string): ReactNode => <p role="note" style={{ ...note, background: 'var(--dv-danger-soft)', color: 'var(--dv-danger)' }}>{message}</p>
  return (
    <section data-testid="dv-verify" aria-label={pick('片段验证', 'Clip verification')}>
      <span style={heading}>{pick('片段验证', 'Clip verification')}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button
          type="button" style={{ ...button, ...busy ? { opacity: 0.6, cursor: 'default' } : {} }} disabled={busy} onClick={verify}
          title={busy
            ? undefined
            : latest === undefined
              ? pick(
                '看这个片段的画面，逐条判断是否符合 prompt。同一段 prompt 验证过的话沿用那次的问题，约 20 秒；没验证过的话先生成问题，约 1 分钟。',
                'Judges the frames of this clip against its prompt, check by check. Reuses the checks of an earlier verification of the same prompt, about 20 seconds; otherwise makes checks first, about a minute.',
              )
              : pick('用同一套问题重新判断这个片段，约 20 秒。', 'Judges this clip again with the same checks, about 20 seconds.')}
        >
          {busy ? pick('验证中…', 'Verifying…') : latest === undefined ? pick('验证片段', 'Verify clip') : pick('重新验证', 'Verify again')}
        </button>
        {improvable && latest !== undefined
          ? (
            <button type="button" style={{ ...button, ...improveBusy ? { opacity: 0.6, cursor: 'default' } : {} }} disabled={improveBusy} onClick={() => { improve(latest.id) }}>
              {improveBusy ? pick('优化中…', 'Improving…') : pick('优化 prompt', 'Improve prompt')}
            </button>
          )
          : null}
        {improvable && improving !== undefined && improved !== null
          ? (
            <button type="button" style={button} aria-expanded={opened === improving.id} onClick={() => { setOpened(opened === improving.id ? null : improving.id) }}>
              {opened === improving.id ? pick('收起 prompt', 'Hide prompt') : pick('查看 prompt', 'View prompt')}
            </button>
          )
          : null}
      </div>
      {latest?.status === 'failed' || latest?.status === 'cancelled'
        ? failed(pick(`验证失败：${latest.error?.message ?? ''}`, `Verification failed: ${latest.error?.message ?? ''}`))
        : null}
      {improvable && (improving?.status === 'failed' || improving?.status === 'cancelled')
        ? failed(pick(`优化失败：${improving.error?.message ?? ''}`, `Improving failed: ${improving.error?.message ?? ''}`))
        : null}
      {improvable && improving !== undefined && improved !== null && opened === improving.id
        ? (
          <div data-testid="dv-improved-prompt" style={{ ...note, background: 'var(--dv-surface-2)' }}>
            {improved.changes.length === 0
              ? null
              : (
                <ul style={{ margin: '0 0 8px', paddingLeft: 18 }}>
                  {improved.changes.map((change, index) => <li key={index}>{change}</li>)}
                </ul>
              )}
            {typeof record.params['prompt'] === 'string'
              ? <PromptDiff before={record.params['prompt']} after={improved.prompt} />
              : <p style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 }}>{improved.prompt}</p>}
            <button type="button" style={{ ...button, marginTop: 8 }} onClick={() => { replacePrompt(improved.prompt); setHanded(improving.id) }}>
              {pick('更新当前 prompt', 'Update current prompt')}
            </button>
            {handed === improving.id
              ? <p role="status" style={{ margin: '8px 0 0', color: 'var(--dv-text-2)' }}>{pick('已替换上方的 prompt，点生成新版本即可渲染。', 'The prompt above is replaced; render a new version to use it.')}</p>
              : null}
          </div>
        )
        : null}
      {report === null
        ? null
        : (
          <div data-testid="dv-verify-summary" style={{ marginTop: 8 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              {counts}
              <button type="button" style={button} aria-expanded={detailsOpen} onClick={() => { setDetailsOpen(true) }}>{pick('查看详情', 'Details')}</button>
            </div>
            {sourceLine}
            {missed.length === 0 ? null : <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'grid', gap: 6 }}>{missed.map(checkRow(false))}</ul>}
          </div>
        )}
      {report === null || !detailsOpen
        ? null
        : (
          <div
            role="dialog" aria-label={pick('验证详情', 'Verification details')} data-testid="dv-verify-result"
            style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', flexDirection: 'column', background: 'var(--dv-surface-1)' }}
          >
            <header style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 12, padding: '16px 16px 12px 20px', borderBottom: '1px solid var(--dv-line)' }}>
              <button type="button" style={button} ref={focusOnOpen} onClick={() => { setDetailsOpen(false) }}>{pick('← 返回', '← Back')}</button>
              <span style={{ fontWeight: 500 }}>{pick(`${node.title} 的验证`, `Verification of ${node.title}`)}</span>
            </header>
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 16 }}>
              {frames === undefined
                ? null
                : (
                  <button type="button" onClick={(event) => { host.preview(frames, event.currentTarget) }} style={{ display: 'block', width: '100%', margin: 0, padding: 0, border: 'none', background: 'none', cursor: 'zoom-in' }} aria-label={pick('查看验证用的画面', 'View the frames the check used')}>
                    <img src={assetUrl(frames)} alt="" style={{ display: 'block', width: '100%', borderRadius: 'var(--dv-radius-md)' }} />
                  </button>
                )}
              {sourceLine}
              {report.review === null
                ? null
                : (
                  <div data-testid="dv-verify-review">
                    <button type="button" style={{ ...heading, padding: 0, border: 'none', background: 'none', cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 500, ...foldButton }} aria-expanded={reviewOpen} onClick={() => { setReviewOpen(!reviewOpen) }}>
                      <FoldArrow open={reviewOpen} />
                      {report.review.length === 0
                        ? pick('问题检查：问题没有修改', 'Check review: no check changed')
                        : pick(`问题检查：${String(report.review.length)} 处修改`, `Check review: ${String(report.review.length)} changes`)}
                    </button>
                    {reviewOpen && report.review.length > 0
                      ? (
                        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                          {report.review.map((change, index) => (
                            <li key={index} data-review={change.kind} style={row}>
                              <span style={{ ...VERDICT_STYLE.unsure, ...badge }}>{reviewWord[change.kind]}</span>
                              <span>{change.into.length === 0 ? change.check : `${change.check} → ${change.into.join(' / ')}`}</span>
                              {change.reason === '' ? null : <span style={{ gridColumn: 2, fontSize: 12, color: 'var(--dv-text-2)' }}>{change.reason}</span>}
                            </li>
                          ))}
                        </ul>
                      )
                      : null}
                  </div>
                )}
              <div style={{ margin: '8px 0 4px' }}>{counts}</div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                {report.checks.map(checkRow(true))}
              </ul>
              {report.audio_checks.length === 0
                ? null
                : (
                  <>
                    <span style={heading}>{pick('未检查（需要听声音）', 'Not checked (needs the sound)')}</span>
                    <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--dv-text-2)' }}>
                      {report.audio_checks.map((check, index) => <li key={index}>{check}</li>)}
                    </ul>
                  </>
                )}
            </div>
          </div>
        )}
    </section>
  )
}
