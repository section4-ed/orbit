import { useEffect, useState } from 'react'
import { useCovered } from '../state/covered'
import { agentWorkflowExamples } from './agentWorkflowExamples'
import styles from './SessionComposer.module.css'

const ROTATION_MS = 12_000
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

export function AgentWorkflowExample({ visible, paused }: { visible: boolean; paused: boolean }) {
  const covered = useCovered()
  const [index, setIndex] = useState(0)
  useEffect(() => {
    if (!visible || paused || covered) return

    const motion = window.matchMedia?.(REDUCED_MOTION)
    let timer: number | undefined
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer)
      timer = undefined
    }
    const canRotate = () => document.visibilityState !== 'hidden' && !motion?.matches
    const sync = () => {
      if (!canRotate()) stop()
      else if (timer === undefined) {
        timer = window.setInterval(() => {
          if (canRotate()) setIndex(i => (i + 1) % agentWorkflowExamples.length)
          else stop()
        }, ROTATION_MS)
      }
    }
    document.addEventListener('visibilitychange', sync)
    motion?.addEventListener('change', sync)
    sync()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', sync)
      motion?.removeEventListener('change', sync)
    }
  }, [visible, paused, covered])

  if (!visible) return null
  return <div className={styles.workflowExample} aria-hidden="true">For example, “{agentWorkflowExamples[index]}”</div>
}
