import { Button, Input, Text } from '@orbit/design-system'
import { ArrowUp, Plus } from 'lucide-react'
import { useState } from 'react'
import type { RefObject } from 'react'
import type { NewTodo } from '../../shared/types'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'

export interface QuickAddProps {
  initialText?: string
  showSubmit?: boolean
  onCreate(input: NewTodo): Promise<unknown>
  /** The text field, so typing on the page can move there. */
  inputRef: RefObject<HTMLInputElement>
}

/**
 * The task capture line: the text and an optional due day; Enter saves it as Chad's own
 * follow-up with no model call. The page moves typing here through inputRef.
 */
export function QuickAdd({ onCreate, inputRef, initialText = '', showSubmit }: QuickAddProps) {
  const [text, setText] = useState(initialText)
  const [dueOn, setDueOn] = useState('')
  // The fields stay enabled while a save is in flight (disabled ones fill grey and drop focus); run() refuses a second.
  const { run, error, busy } = useAction()

  const save = () => {
    const value = text.trim()
    if (!value) return
    void run(async () => {
      await onCreate({ text: value, dueOn: dueOn || null })
      setText(current => current === text ? '' : current)
      setDueOn(current => current === dueOn ? '' : current)
    })
  }

  return (
    <div className={styles.quickAdd}>
      <div className={styles.quickLine}>
        <Input
          ref={inputRef}
          size="sm"
          icon={<Plus />}
          className={styles.quickText}
          aria-label="New todo"
          placeholder="Add a follow-up"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              save()
            }
          }}
        />
        <Input
          type="date"
          size="sm"
          className={styles.quickDate}
          aria-label="Due date"
          value={dueOn}
          onChange={(e) => setDueOn(e.target.value)}
        />
        {showSubmit && <Button size="sm" hierarchy="ghost" iconOnly startIcon={<ArrowUp />} aria-label="Save task"
          disabled={busy || !text.trim()} onClick={save} />}
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}
