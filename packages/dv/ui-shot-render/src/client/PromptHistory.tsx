/**
 * The prompt history of a shot's editor, folded under a Prompt 历史 / Prompt history toggle that counts its entries.
 * The entries, newest first, are the prompts of the node's versions, one per version whose record holds a text prompt
 * (渲染 v<n> / Rendered v<n>, the first marked 原始 / original); a prompt that was written or rewritten but not rendered
 * has no entry. One entry is marked 输入框中 / In the composer: the entry last handed to the composer while the
 * composer still holds its prompt, else the entry of the version on show while the composer holds that version's own
 * prompt; edits typed into the composer since do not count, and a rewritten prompt marks none. Every other entry offers
 * 对比 / Compare, the composer's prompt against the entry word by word, and 使用这个 / Use this one, which hands the
 * entry's prompt to the composer, which sends nothing.
 *
 * @module @dv/ui-shot-render/PromptHistory
 */
import { useState, type CSSProperties, type ReactNode } from 'react'
import type {} from '@dv/ui-canvas/contract'
import type { TakeSectionProps } from '@dv/ui-generation/generation-kit.tsx'
import { useText } from '@dv/ui-kit/locale.ts'
import type { ProjectRecord } from '@dv/ui-kit/types.ts'
import { FoldArrow, foldButton } from './FoldArrow.tsx'
import { PromptDiff } from './PromptDiff.tsx'

/** The prompt of one version. */
interface Entry {
  /** The version's record. */
  id: string
  at: string
  prompt: string
  /** The 1-based number of the version. */
  version: number
}

const heading: CSSProperties = {
  display: 'block', marginTop: 16, marginBottom: 4, padding: 0, border: 'none', background: 'none', cursor: 'pointer', font: 'inherit',
  fontSize: 12, lineHeight: '16px', fontWeight: 500, color: 'var(--dv-text-2)',
}
const small: CSSProperties = {
  padding: '2px 10px', border: 'none', borderRadius: 'var(--dv-radius-md)', background: 'var(--dv-accent-soft)', color: 'var(--dv-accent-text)', cursor: 'pointer', font: 'inherit', fontSize: 12,
}

/**
 * The prompts of a node's versions, newest first.
 * @param versions - the node's versions, oldest first.
 * @param records - the project's records.
 * @returns one entry per version whose record holds a text prompt.
 */
function entriesOf(versions: readonly string[], records: readonly ProjectRecord[]): Entry[] {
  return records.flatMap((record) => {
    const prompt = record.params['prompt']
    const version = versions.indexOf(record.id) + 1
    return version > 0 && typeof prompt === 'string' ? [{ id: record.id, at: record.created_at, prompt, version }] : []
  }).sort((a, b) => b.version - a.version)
}

/**
 * The section.
 * @param props - the take, the state, the prompt the composer was lent, and its replacement.
 * @returns the element, or null while the composer has no prompt.
 */
export function PromptHistory(props: TakeSectionProps): ReactNode {
  const { node, state, prompt, replacePrompt } = props
  const pick = useText()
  const [open, setOpen] = useState(false)
  const [compared, setCompared] = useState<string | null>(null)
  // The entry whose prompt the user last handed to the composer.
  const [used, setUsed] = useState<string | null>(null)
  if (prompt === null) return null
  const entries = entriesOf(node.versions, state.components.proj.records)
  const marked = (entries.find(entry => entry.id === used && entry.prompt === prompt)
    ?? entries.find(entry => entry.id === node.record.id && entry.prompt === prompt))?.id
  return (
    <section data-testid="dv-prompt-history" aria-label={pick('Prompt 历史', 'Prompt history')}>
      <button type="button" style={{ ...heading, ...foldButton }} aria-expanded={open} onClick={() => { setOpen(!open) }}>
        <FoldArrow open={open} />
        {pick(`Prompt 历史（${String(entries.length)}）`, `Prompt history (${String(entries.length)})`)}
      </button>
      {open
        ? (
          <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}>
            {entries.map((entry) => {
              const current = entry.id === marked
              const label = entry.version === 1
                ? pick('渲染 v1（原始）', 'Rendered v1 (original)')
                : pick(`渲染 v${String(entry.version)}`, `Rendered v${String(entry.version)}`)
              return (
                <li key={entry.id} data-entry={entry.id} style={{ padding: '8px 12px', borderRadius: 'var(--dv-radius-md)', background: 'var(--dv-surface-2)' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontWeight: 500 }}>{label}</span>
                    <span style={{ fontSize: 12, color: 'var(--dv-text-2)' }}>{new Date(entry.at).toLocaleString()}</span>
                    {current
                      ? <span style={{ fontSize: 12, color: 'var(--dv-accent-text)' }}>{pick('输入框中', 'In the composer')}</span>
                      : (
                        <>
                          <button type="button" style={small} aria-expanded={compared === entry.id} onClick={() => { setCompared(compared === entry.id ? null : entry.id) }}>
                            {compared === entry.id ? pick('收起对比', 'Hide comparison') : pick('对比', 'Compare')}
                          </button>
                          <button type="button" style={small} onClick={() => { replacePrompt(entry.prompt); setUsed(entry.id); setCompared(null) }}>
                            {pick('使用这个', 'Use this one')}
                          </button>
                        </>
                      )}
                  </div>
                  {!current && compared === entry.id
                    ? <div style={{ marginTop: 8 }}><PromptDiff before={prompt} after={entry.prompt} /></div>
                    : null}
                </li>
              )
            })}
          </ol>
        )
        : null}
    </section>
  )
}
