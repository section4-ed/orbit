import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Button, Input, Text } from '@orbit/design-system'
import { GROUP_LABEL_MAX } from '../../shared/board'
import { DialogPortal } from '../DialogPortal'
import { useAction } from '../state/useAction'
import dialog from '../dialog.module.css'
import styles from './AgentChart.module.css'
import type { AgentGroup } from './groupStorage'
import type { Summary } from './weekly'

/** Only offer unassigned agents. A change of team is an explicit drag between teams. */
export function TeamDialog({ team, available, submit, close, restoreFocus }: {
  team?: AgentGroup
  available: Summary[]
  submit(label: string, members: string[]): Promise<void>
  close(): void
  restoreFocus(): void
}) {
  const [name, setName] = useState('')
  const [chosen, setChosen] = useState(new Set<string>())
  const { busy, error, run } = useAction()
  const members = available.filter(row => chosen.has(row.id)).map(row => row.id)
  return <Dialog.Root open onOpenChange={open => { if (!open) close() }}>
    <DialogPortal>
      <Dialog.Overlay className={dialog.overlay} />
      <Dialog.Content className={`${dialog.content} ${dialog.confirm}`} aria-describedby={undefined} data-scrollable
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
        <form className={styles.form} onSubmit={async e => {
          e.preventDefault()
          if (await run(() => submit(team?.label ?? name.trim(), members))) close()
        }}>
          <Dialog.Title asChild><Text as="h2" variant="heading-h3">{team ? `Add agents to ${team.label}` : 'New team'}</Text></Dialog.Title>
          {!team && <Input aria-label="Team name" placeholder="Team name" value={name} maxLength={GROUP_LABEL_MAX}
            onChange={e => setName(e.target.value)} />}
          {!!available.length && <fieldset>
            <legend>Unassigned agents</legend>
            {available.map(({ id, name, snapshot, external }) =>
              <label key={id}>
                <input type="checkbox" checked={chosen.has(id)} onChange={e => {
                  const next = new Set(chosen)
                  if (e.target.checked) next.add(id)
                  else next.delete(id)
                  setChosen(next)
                }} />
                <span>{name}</span>
                <Text as="span" variant="body-xs" tone="tertiary">{snapshot?.folder ?? external?.provider}</Text>
              </label>)}
          </fieldset>}
          {error && <Text role="alert" variant="body-sm" tone="system-destructive">{error}</Text>}
          <div>
            <Dialog.Close asChild><Button hierarchy="ghost">Cancel</Button></Dialog.Close>
            <Button type="submit" hierarchy="primary" disabled={busy || (team ? !members.length : !name.trim())}>
              {team ? 'Add agents' : 'Create team'}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </DialogPortal>
  </Dialog.Root>
}
