import { Input, Text } from '@orbit/design-system'
import { GripVertical, Layers } from 'lucide-react'
import type { HTMLAttributes, ReactNode } from 'react'
import { GROUP_LABEL_MAX } from '../../shared/board'
import { ColumnHead } from '../board/status'
import type { DropSpot } from '../state/useDragDrop'
import { GroupMenu, useGroupCard } from './groupControls'
import { LinkActions } from '../links/LinkActions'
import styles from './GroupSection.module.css'

/** A named drop target. Pages keep their own row layout and count only visible members. */
export function GroupSection({ group, count, children, onRename, onDissolve, drop, dragHandle, naming, onNamed, className, headingClassName, linkKey, actions }: {
  group: { id: string; label: string }
  linkKey?: string
  actions?: ReactNode
  count: number
  children: ReactNode
  className: string
  headingClassName: string
  onRename(groupId: string, label: string): Promise<unknown>
  onDissolve(groupId: string): Promise<unknown>
  drop?: DropSpot
  dragHandle?: HTMLAttributes<HTMLElement> | undefined
  naming: boolean
  onNamed(): void
}) {
  const { run, busy, error, edit } = useGroupCard({
    name: group.label, onRename: label => onRename(group.id, label), naming, onNamed,
  })
  const handle = edit.editing ? undefined : dragHandle
  const Mark = handle ? GripVertical : Layers
  return (
    <section {...drop?.props} data-land-key={linkKey} aria-label={group.label} className={drop?.active ? `${className} ${styles.dropOn}` : className}>
      <ColumnHead
        className={headingClassName}
        dragHandle={handle && { ...handle, title: 'Drag to reorder teams' }}
        icon={<Mark size={14} aria-hidden className={styles.groupMark} />}
        label={
          edit.editing ? (
            <Input
              size="sm"
              className={styles.groupNameField}
              aria-label="Group name"
              maxLength={GROUP_LABEL_MAX}
              onFocus={(e) => e.target.select()}
              {...edit.inputProps}
            />
          ) : (
            <button type="button" className={styles.groupName} aria-label={`Rename ${group.label}`} title={group.label} disabled={busy} onClick={edit.begin}>
              {group.label}
            </button>
          )
        }
        count={count}
        action={
          <>
            {actions}
            {linkKey && <LinkActions kind="group" objectKey={linkKey} />}
            <GroupMenu name={group.label} onRename={edit.begin} onDissolve={() => void run(() => onDissolve(group.id))} />
          </>
        }
      />
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      {children}
    </section>
  )
}
