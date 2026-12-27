import { Text } from '@orbit/design-system'
import { FilePenLine } from 'lucide-react'
import type { SessionHit } from '../../shared/types'
import { useDraftEntries } from './draftDiscovery'
import { useDraftResults, type DraftSessionLookup } from './draftResults'
import styles from './DraftsList.module.css'

/** Mount inside the open Pins menu. Each button opens the exact session owning the draft. */
export function DraftsList({ resolveSession, onOpen }: {
  resolveSession?: DraftSessionLookup
  onOpen(session: SessionHit): void
}) {
  const entries = useDraftEntries()
  const rows = useDraftResults(entries, resolveSession)
  if (!rows.length) {
    return <Text as="p" variant="body-sm" tone="tertiary" className={styles.empty}>No drafts yet</Text>
  }
  return (
    <ul aria-label="Drafts" className={styles.list}>
      {rows.map(({ key, session, preview }) => (
        <li key={key}>
          <button type="button" className={styles.row} aria-label={`Open draft in ${session.title}`} onClick={() => onOpen(session)}>
            <FilePenLine size={14} aria-hidden />
            <span className={styles.label}>
              <Text as="span" variant="body-sm" className={styles.line} title={session.title}>{session.title}</Text>
              <Text as="span" variant="body-xs" tone="tertiary" className={styles.line}>{preview}</Text>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}
