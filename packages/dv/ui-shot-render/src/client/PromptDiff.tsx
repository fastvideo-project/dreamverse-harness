/**
 * One prompt against another, word by word, as the shot editor's verification section and prompt history show it.
 *
 * @module @dv/ui-shot-render/PromptDiff
 */
import { diffWordsWithSpace } from 'diff'
import type { CSSProperties, ReactNode } from 'react'

const ADDED: CSSProperties = { background: 'var(--dv-ok-soft)', color: 'var(--dv-ok)', textDecoration: 'none' }
const REMOVED: CSSProperties = { background: 'var(--dv-danger-soft)', color: 'var(--dv-danger)', textDecoration: 'line-through' }

/**
 * The diff.
 * @param props - the earlier prompt and the later one.
 * @returns the words of both in reading order: removed words red and struck through, added words green.
 */
export function PromptDiff({ before, after }: { before: string; after: string }): ReactNode {
  return (
    <p data-testid="dv-prompt-diff" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 }}>
      {diffWordsWithSpace(before, after).map((part, index) => (
        part.added
          ? <ins key={index} data-change="added" style={ADDED}>{part.value}</ins>
          : part.removed
            ? <del key={index} data-change="removed" style={REMOVED}>{part.value}</del>
            : <span key={index}>{part.value}</span>
      ))}
    </p>
  )
}
