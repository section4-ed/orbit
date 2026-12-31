import { Text } from '@orbit/design-system'
import { ChevronRight, Pause, Play } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { planSummary } from '../../shared/agentPlan'
import { effortLabel, modelLabel } from '../../shared/models'
import { hasManagedSchedule, type ManagedConfig, type ManagedDraft, type ManagedRequest, type ManagedTiming } from '../../shared/managedRuns'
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

type Schedule = NonNullable<ManagedRequest['replace']>

export function ManagedScheduleReview({ draft, previous, config, timeZone, replace, advanced, showAgent = true }: Schedule & {
  previous?: ManagedDraft
  replace?: Schedule
  timeZone: string
  advanced?: boolean
  showAgent?: boolean
}) {
  if (replace) return <ReplacementReview draft={draft} config={config} timeZone={timeZone} replace={replace} />
  return (
    <div className={styles.details}>
      <ScheduleFacts config={config} timeZone={timeZone} advanced={advanced} agent={showAgent ? draft.definition.name : undefined} />
      <ManagedInstructions draft={draft} previous={previous} />
    </div>
  )
}

function ReviewDetails({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details className={styles.reviewDetails} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><ChevronRight size={16} aria-hidden />{label}</summary>
      {open && children}
    </details>
  )
}

function ScheduleChange({ draft, config, pause }: Schedule & { pause?: boolean }) {
  const Icon = pause ? Pause : Play
  return (
    <div className={styles.scheduleChange}>
      <Text as="span" variant="body-emphasis-sm" tone={pause ? 'secondary' : 'system-success'}>
        <Icon size={14} aria-hidden />{pause ? 'Pause' : 'Enable'}
      </Text>
      <Text as="strong" variant="body-emphasis-md">{draft.definition.name}</Text>
      <Text as="span" variant="body-sm" tone="secondary">{scheduleLabel(config)}</Text>
    </div>
  )
}

function ReplacementReview({ draft, config, replace, timeZone }: Schedule & { replace: Schedule; timeZone: string }) {
  const summary = planSummary(draft.definition)
  return (
    <div className={styles.replacement}>
      <div>
        <div className={styles.changes}>
          <ScheduleChange draft={draft} config={config} />
          <ScheduleChange {...replace} pause />
        </div>
        <Text variant="body-sm" tone="tertiary" className={styles.zone}>{zoneLabel(config, timeZone)}</Text>
      </div>
      <div className={styles.field}>
        <Text as="h3" variant="body-emphasis-md">{draft.definition.name}</Text>
        {summary && <Text variant="body-sm" tone="secondary" className={styles.goal}>{summary}</Text>}
      </div>
      <ScheduleFacts config={config} />
      <div>
        <ReviewDetails label={`Full ${draft.definition.schemaVersion === 3 ? 'plan' : 'instructions'} · Revision ${draft.revision}`}>
          <PlanPresentation plan={draft.definition} />
        </ReviewDetails>
        <ReviewDetails label={`${replace.draft.definition.name} · Plan and settings`}>
          <ScheduleFacts config={replace.config} />
          <ManagedInstructions draft={replace.draft} />
        </ReviewDetails>
      </div>
    </div>
  )
}

function zoneLabel(config: ManagedTiming, timeZone: string) {
  const localZone = scheduleZone(config, timeZone)
  return localZone && localZone !== timeZone ? `${localZone} (${timeZone})` : timeZone
}

export function ScheduleFacts({ config, timeZone, agent, advanced }: { config: ManagedConfig; advanced?: boolean; timeZone?: string; agent?: string }) {
  const model = modelLabel(config.model, config.provider)
  return (
    <dl className={styles.facts}>
      {agent && <><dt>Agent</dt><dd>{agent}</dd></>}
      {timeZone && <><dt>Schedule</dt><dd>{scheduleLabel(config, advanced)}
        {hasManagedSchedule(config) && <span className={styles.exact}>{zoneLabel(config, timeZone)}</span>}
      </dd></>}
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
