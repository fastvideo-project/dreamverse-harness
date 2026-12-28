/**
 * The sections under the composer of a shot's editor: the verification of the take's video, then the prompt history.
 *
 * @module @dv/ui-shot-render/ShotSections
 */
import type { ReactNode } from 'react'
import type { TakeSectionProps } from '@dv/ui-generation/generation-kit.tsx'
import { PromptHistory } from './PromptHistory.tsx'
import { VerifySection } from './VerifySection.tsx'

/**
 * The sections.
 * @param props - what the take editor lends its kind's section.
 * @returns the element.
 */
export function ShotSections(props: TakeSectionProps): ReactNode {
  return (
    <>
      <VerifySection {...props} />
      <PromptHistory {...props} />
    </>
  )
}
