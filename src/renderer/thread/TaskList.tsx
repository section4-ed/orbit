import { Text, VisuallyHidden } from '@orbit/design-system'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { taskListLine, taskProgress, tasksSettled, type TaskStatus } from '../../shared/taskList'
import type { SessionTasks } from '../../shared/thread'
import { STATUS_LOOK } from '../board/look'
import styles from './TaskList.module.css'

/** Each step status in the board's status looks: Done's check, Working's spinning arc, Ready's empty circle. */
const STEP_LOOK: Record<TaskStatus, { look: (typeof STATUS_LOOK)[keyof typeof STATUS_LOOK]; label: string }> = {
  completed: { look: STATUS_LOOK.done, label: 'Done' },
  in_progress: { look: STATUS_LOOK.working, label: 'In progress' },
  pending: { look: STATUS_LOOK.ready, label: 'To do' },
}

/** Only task steps stay pinned above the composer. The session panel owns background work. */
export function TaskList({ tasks }: { tasks: SessionTasks }) {
  const [chosen, setChosen] = useState<boolean | null>(null)
  const { steps, turnOpen } = tasks
  if (!steps.length || (tasksSettled(steps) && !turnOpen && chosen !== true)) return null
  const open = chosen ?? true
  return (
    <section aria-label="Tasks" className={styles.tasks}>
      <button type="button" className={styles.toggle} aria-expanded={open} onClick={() => setChosen(!open)}>
        <ChevronRight size={14} aria-hidden className={open ? styles.chevronOpen : styles.chevron} />
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.line}>
          {open ? taskProgress(steps) : taskListLine(steps)}
        </Text>
      </button>
      {open && (
        <ol className={styles.steps} aria-label="Task list">
          {steps.map((step, i) => {
            const { look, label } = STEP_LOOK[step.status]
            return (
              <li key={i} className={styles.step} data-status={step.status}>
                <look.Icon size={14} color={look.color} aria-hidden className={step.status === 'in_progress' ? styles.spin : styles.mark} />
                <VisuallyHidden>{label}</VisuallyHidden>
                <span className={styles.body}>
                  <Text variant="body-sm" tone={step.status === 'completed' ? 'tertiary' : 'primary'} as="span">
                    {step.text}
                  </Text>
                </span>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
