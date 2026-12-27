import { Text } from '@orbit/design-system'
import { effortLabel, modelLabel } from '../../shared/models'
import { hasManagedSchedule, type ManagedConfig, type ManagedDraft, type ManagedTiming } from '../../shared/managedRuns'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { MANAGED_DEFAULT_EFFORT, scheduleLabel } from '../agents/ManagedScheduleFields'
import { PlanPresentation } from '../agents/PlanPresentation'
import { folderName } from '../board/folders'
import styles from './ManagedScheduleCard.module.css'

export function scheduleZone(config: ManagedTiming, timeZone: string) {
  if (!hasManagedSchedule(config)) return null
  return new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: 'longGeneric' })
    .formatToParts().find(({ type }) => type === 'timeZoneName')?.value ?? timeZone
}

export function ManagedInstructions({ draft, previous }: { draft: ManagedDraft; previous?: ManagedDraft }) {
  return (
    <section className={styles.instructions}>
      <Text variant="body-emphasis-sm" as="h3">{draft.definition.schemaVersion === 3 ? 'Plan' : 'Instructions'} · Revision {draft.revision}</Text>
      <PlanPresentation plan={draft.definition} previous={previous?.definition} />
    </section>
  )
}

export function ManagedScheduleReview({ draft, previous, config, timeZone, showAgent = true }: {
  draft: ManagedDraft
  previous?: ManagedDraft
  config: ManagedConfig
  timeZone: string
  showAgent?: boolean
}) {
  return (
    <div className={styles.details}>
      <ScheduleFacts config={config} timeZone={timeZone} agent={showAgent ? draft.definition.name : undefined} />
      <ManagedInstructions draft={draft} previous={previous} />
    </div>
  )
}

export function ScheduleFacts({ config, timeZone, agent }: { config: ManagedConfig; timeZone: string; agent?: string }) {
  const model = modelLabel(config.model, config.provider)
  const localZone = scheduleZone(config, timeZone)
  return (
    <dl className={styles.facts}>
      {agent && <><dt>Agent</dt><dd>{agent}</dd></>}
      <dt>Schedule</dt><dd>{scheduleLabel(config)}
        {hasManagedSchedule(config) && <span className={styles.exact}>{localZone && localZone !== timeZone ? `${localZone} (${timeZone})` : timeZone}</span>}
      </dd>
      {config.slackCheck && <>
        <dt>Slack check</dt><dd>{config.slackCheck.channelId}
          <span className={styles.exact}>Codex reads this channel. Housekeeping screens new excerpts. Files and large batches go straight to the agent.</span>
        </dd>
        <dt>Run when</dt><dd>{config.slackCheck.match}</dd>
      </>}
      <dt>Model</dt><dd>{PROVIDER_NAME[config.provider]} · {model}
        {model !== config.model && <code className={styles.exact}>{config.model}</code>}
      </dd>
      <dt>Reasoning effort</dt><dd>{config.effort == null ? MANAGED_DEFAULT_EFFORT : effortLabel(config.effort)}</dd>
      <dt>Project folder</dt><dd>{folderName(config.folder)}<span className={styles.exact}>{config.folder}</span></dd>
      <dt>Permissions</dt><dd>Auto</dd>
    </dl>
  )
}
