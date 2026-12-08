/**
 * The arrow at the start of a folding heading of the shot editor's sections: it points right while the section is
 * folded and down while it is open.
 *
 * @module @dv/ui-shot-render/FoldArrow
 */
import type { CSSProperties, ReactNode } from 'react'
import { IconChevronRightOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'

/** The style of a button that folds a section: the arrow, then the label, centred on one line. */
export const foldButton: CSSProperties = { display: 'flex', alignItems: 'center', gap: 4 }

/**
 * The arrow.
 * @param props - whether the section is open.
 * @returns the element, hidden from assistive technology, which reads the button's `aria-expanded`.
 */
export function FoldArrow({ open }: { open: boolean }): ReactNode {
  return (
    <span aria-hidden="true" style={{ display: 'inline-flex', transition: 'transform 120ms', transform: open ? 'rotate(90deg)' : 'none' }}>
      <IconChevronRightOutlineMedium size={16} />
    </span>
  )
}
