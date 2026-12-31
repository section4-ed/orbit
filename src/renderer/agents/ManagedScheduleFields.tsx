import { useMemo } from 'react'
import { Button, DropdownSelect, Input, Text, Textarea } from '@orbit/design-system'
import { hasManagedSchedule, normalizeManagedCron, sameManagedTiming, type ManagedBinding, type ManagedBridge, type ManagedProject, validSlackCheck, type SlackCheck, managedCronError, type ManagedModel, type ManagedTiming } from '../../shared/managedRuns'
import { hourLabel, intervals, schedulePattern, type DayChoice, type Hours, type Repeat } from '../../shared/managedSchedule'
import { effortLabel } from '../../shared/models'
import { nextCronFire, scheduleInWords } from '../../shared/standing'
import styles from './ManagedAgents.module.css'
import { DayToggles } from '../settings/DayToggles'

export { managedDaysLabel, cronLabel, scheduleLabel } from '../../shared/managedRuns'

const DAYS = [
  { value: 'daily', label: 'Every day' }, { value: 'weekdays', label: 'Weekdays' }, { value: 'custom', label: 'Specific days' },
] as const
const CADENCES = [...DAYS, { value: 'monthly', label: 'Monthly' }, ...intervals, { value: 'cron', label: 'Advanced' }] as const
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))
const hourOptions = (first: number) => Array.from({ length: 24 }, (_, i) => ({
  value: String(first + i), label: hourLabel(first + i),
}))

function Choice<T extends string>({ name, value, options, disabled, change }: {
  name: string
  value: T
  options: readonly { value: T; label: string }[]
  disabled: boolean
  change(value: T): void
}) {
  return <div className={styles.executionField}>
    {name}
    <DropdownSelect name={name} options={options} hierarchy="secondary" value={value} disabled={disabled}
      onValueChange={key => {
        const choice = options.find(option => option.value === key)
        if (choice) change(choice.value)
      }} />
  </div>
}

function HourRange({ hours, disabled, change }: { hours: Hours; disabled: boolean; change(hours: Hours): void }) {
  const starts = useMemo(() => hourOptions(0), [])
  const ends = useMemo(() => hourOptions(1), [])
  return <>
    <div className={styles.executionSettings}>
      <Choice name="From" options={starts} value={String(hours.start)} disabled={disabled}
        change={start => change({ ...hours, start: Number(start) })} />
      <Choice name="Until" options={ends} value={String(hours.end)} disabled={disabled}
        change={end => change({ ...hours, end: Number(end) })} />
    </div>
    {hours.end <= hours.start && <Text variant="body-sm" tone="system-destructive">Choose an end time after the start time.</Text>}
  </>
}

export function managedDate(at: number, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(at)
}

export const MANAGED_DEFAULT_EFFORT = 'Provider default'
export const MANAGED_SESSION_CHANGE = 'Changing the folder, model, or reasoning effort starts a new session on the next run.'

export function ManagedEffort({ model, effort, disabled, onChange }: {
  model: ManagedModel
  effort: string | null
  disabled: boolean
  onChange(effort: string | null): void
}) {
  const options = [{ value: '', label: MANAGED_DEFAULT_EFFORT }, ...model.efforts.map((value) => ({ value, label: effortLabel(value) }))]
  if (effort !== null && !model.efforts.includes(effort))
    options.push({ value: effort, label: `${effortLabel(effort)} (unavailable)` })
  return <DropdownSelect name="Reasoning effort" options={options} hierarchy="secondary" value={effort ?? ''} disabled={disabled}
    onValueChange={(value) => onChange(value || null)} />
}

function ManagedDays({ days, disabled, onChange }: {
  days: number[]
  disabled: boolean
  onChange(days: number[]): void
}) {
  return <>
    <DayToggles label="Schedule days" days={days} disabled={disabled} onChange={onChange} />
    {!days.length && <Text variant="body-sm" tone="secondary">Choose one or more days.</Text>}
  </>
}

type Settings = ManagedTiming & { slackCheck?: SlackCheck }

interface Picker {
  cadence: Repeat
  on: DayChoice
  days: number[]
  hours: Hours | null
  time: string
  monthDay: string
  cron: string
}

function pickerTiming({ cadence, on, days, hours, time, monthDay, cron }: Picker): ManagedTiming {
  if (cadence === 'cron') return { time: null, cadence, cron: normalizeManagedCron(cron) }
  if (cadence === 'monthly') {
    const [hour, minute] = time.split(':')
    return { time: null, cadence: 'cron', cron: time ? `${Number(minute)} ${Number(hour)} ${monthDay} * *` : '' }
  }
  if (cadence === 'daily' || cadence === 'weekdays' || cadence === 'custom')
    return { time: time || null, cadence, ...(cadence === 'custom' && { days }) }
  const weekdays = on === 'daily' ? '*' : on === 'weekdays' ? '1-5' : days.join(',')
  const range = hours ? `${hours.start}-${hours.end - 1}` : '*'
  return { time: null, cadence: 'cron', cron: `${cadence} ${range} * * ${weekdays}` }
}

export function timingForm(saved?: Settings | null) {
  const pattern = saved?.cron ? schedulePattern(saved.cron) : undefined
  const picker: Picker = {
    time: saved?.time ?? '', cadence: saved?.cadence ?? 'daily', days: saved?.days ?? [], cron: saved?.cron ?? '',
    on: DAYS.find(day => day.value === saved?.cadence)?.value ?? 'daily', hours: null, monthDay: '1', ...pattern,
  }
  return {
    ...picker, original: pattern ? { ...pickerTiming(picker), expression: picker.cron } : undefined,
    slackCheck: saved?.slackCheck, enableOverride: undefined as boolean | undefined,
  }
}

type TimingForm = ReturnType<typeof timingForm>

function matchesFields(timing: ManagedTiming, other?: ManagedTiming | null) {
  return timing.time === (other?.time ?? null) && timing.cadence === (other?.cadence ?? 'daily') &&
    timing.cron === other?.cron && timing.days?.join() === other?.days?.join()
}

function invalidPicker({ cadence, cron, time, days, on, hours }: Picker) {
  if (cadence === 'cron') return !!managedCronError(cron)
  if (cadence === 'monthly') return !time
  if (cadence === 'custom') return !days.length
  if (cadence === 'daily' || cadence === 'weekdays') return false
  return (on === 'custom' && !days.length) || (!!hours && hours.end <= hours.start)
}

export function scheduleEdit(form: TimingForm, saved: ManagedBinding | null | undefined, revision: number) {
  const { cadence, slackCheck, original } = form
  const picked = pickerTiming(form)
  // Keep the exact expression when the controls still describe the saved schedule.
  // Day presets and individual days can describe the same paused weekly schedule.
  const unchanged = original && cadence !== 'cron' && (original.cron
    ? picked.cron === original.cron
    : sameManagedTiming(picked, original))
  const timing: Settings = unchanged ? { time: null, cadence: 'cron', cron: original.expression } : picked
  if (slackCheck) timing.slackCheck = slackCheck
  const dirty = !matchesFields(timing, saved) ||
    slackCheck?.channelId !== saved?.slackCheck?.channelId || slackCheck?.match !== saved?.slackCheck?.match
  // Resolve the zone and compare cron dates once when the user asks to review.
  const review = async (api: ManagedBridge, folder: string): Promise<ScheduleReview> => {
    const { project, timeZone } = await api.reviewFolder(folder)
    const enable = hasManagedSchedule(timing) && (saved?.revision !== revision || saved.enabled || !sameManagedTiming(timing, saved))
    return { project, timeZone, enable }
  }
  const invalid = invalidPicker(form) || (!!slackCheck && (!validSlackCheck(slackCheck) || !hasManagedSchedule(timing)))
  return { timing, dirty, review, invalid }
}

export function ManagedTimingFields({ form, disabled, edit, timeLabel }: {
  form: TimingForm
  disabled: boolean
  edit(patch: Partial<Picker>): void
  timeLabel: string
}) {
  const { cadence, time, hours, on, days, monthDay } = form
  const interval = intervals.some(option => option.value === cadence)
  return <>
    <div className={styles.executionSettings}>
      <Choice name="Repeat" options={CADENCES} value={cadence} disabled={disabled}
        change={value => edit({ cadence: value, on: DAYS.find(day => day.value === value)?.value ?? on })} />
      {interval && <Choice name="Days" options={DAYS} value={on} disabled={disabled} change={on => edit({ on })} />}
      {cadence === 'monthly' && <Choice name="Day of month" options={MONTH_DAYS} value={monthDay}
        disabled={disabled} change={monthDay => edit({ monthDay })} />}
      {!interval && cadence !== 'cron' && <label className={styles.executionField}>
        {timeLabel}
        <Input type="time" value={time} disabled={disabled} onChange={event => edit({ time: event.target.value })} />
      </label>}
    </div>
    {(cadence === 'custom' || (interval && on === 'custom')) &&
      <ManagedDays days={days} disabled={disabled} onChange={days => edit({ days })} />}
    {interval && <>
      <label className={styles.approval}>
        <input type="checkbox" checked={!!hours} disabled={disabled}
          onChange={event => edit({ hours: event.target.checked ? { start: 9, end: 17 } : null })} />
        Limit to certain hours
      </label>
      {hours && <HourRange hours={hours} disabled={disabled} change={hours => edit({ hours })} />}
    </>}
    {cadence === 'monthly' && !time && <Text variant="body-sm" tone="secondary">Choose a time for the monthly run.</Text>}
    {cadence === 'monthly' && Number(monthDay) > 28 &&
      <Text variant="body-sm" tone="secondary">Months without this date are skipped.</Text>}
    {cadence === 'cron' && <ManagedCron value={form.cron} disabled={disabled} onChange={cron => edit({ cron })} />}
    {!interval && cadence !== 'monthly' && cadence !== 'cron' && !form.slackCheck &&
      <Text variant="body-sm" tone="secondary">Leave the time blank for manual runs.</Text>}
  </>
}

export type ScheduleReview = { project: ManagedProject; timeZone: string; enable: boolean }

export function ScheduleApproval({ enabled, disabled, onChange }: {
  enabled: boolean
  disabled: boolean
  onChange(enabled: boolean): void
}) {
  return <label className={styles.approval}>
    <input type="checkbox" checked={enabled} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    Enable schedule on approval
  </label>
}

function ManagedCron({ value, disabled, onChange }: {
  value: string
  disabled: boolean
  onChange(value: string): void
}) {
  const error = managedCronError(value)
  const next = error ? null : nextCronFire(value, new Date())
  const label = scheduleInWords(value)
  const hint = next && label === value
    ? 'Next local time ' + next.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : label
  return <>
    <label>
      Cron expression
      <Input value={value} placeholder="*/15 * * * *" disabled={disabled} maxLength={256}
        onChange={(event) => onChange(event.target.value)} />
    </label>
    <Text variant="body-sm" tone={error && value ? 'system-destructive' : 'secondary'}>
      {value ? error ?? hint : 'Minute, hour, day of month, month, weekday. Use */15 * * * * for every 15 minutes.'}
    </Text>
  </>
}

export function SlackFields({ value, disabled, onChange }: {
  value?: SlackCheck
  disabled: boolean
  onChange(value?: SlackCheck): void
}) {
  if (!value) return <div><Button hierarchy="ghost" disabled={disabled}
    onClick={() => onChange({ channelId: '', match: '' })}>Add Slack check</Button></div>
  return <>
    <label>Public Slack channel ID
      <Input value={value.channelId} disabled={disabled} maxLength={16} placeholder="C0123456789"
        onChange={event => onChange({ ...value, channelId: event.target.value.trim() })} />
    </label>
    <label>When should the agent run?
      <Textarea value={value.match} disabled={disabled} maxLength={500} rows={2} placeholder="Requests for a release review"
        onChange={event => onChange({ ...value, match: event.target.value })} />
    </label>
    <Text variant="body-sm" tone="secondary">
      On schedule, Codex checks Slack. Housekeeping screens new excerpts. Quiet checks use no model.
      Files and large batches go straight to the agent. Run now skips this filter.
    </Text>
    <div><Button hierarchy="ghost" disabled={disabled} onClick={() => onChange()}>Remove Slack check</Button></div>
  </>
}
