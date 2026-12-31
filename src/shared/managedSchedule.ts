import { DAY_SHORT } from './schedule'
import { parseCron, scheduleInWords } from './standing'

export const intervals = [
  { value: '*/5', label: 'Every 5 minutes' },
  { value: '*/10', label: 'Every 10 minutes' },
  { value: '*/15', label: 'Every 15 minutes' },
  { value: '*/30', label: 'Every 30 minutes' },
  { value: '0', label: 'Every hour' },
] as const

export type DayChoice = 'daily' | 'weekdays' | 'custom'
export type Repeat = DayChoice | 'monthly' | 'cron' | typeof intervals[number]['value']
export type Hours = { start: number; end: number }

let clock: Intl.DateTimeFormat | undefined
export function managedClock(time: string) {
  clock ??= new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  })
  return clock.format(new Date(`2000-01-01T${time}:00Z`))
}

export function hourLabel(hour: number) {
  return managedClock(String(hour % 24).padStart(2, '0') + ':00')
}

// Only decode schedules the picker can represent exactly. In particular, cron can
// combine day of month and day of week with OR, which isn't a weekly schedule.
export function schedulePattern(expression: string) {
  const [minute, hour = '', date, month, weekday] = expression.split(' ')
  if (month !== '*') return
  const parsed = parseCron(expression)
  if (!parsed) return
  const days = [...parsed.weekdays].sort((a, b) => a - b)
  const on: DayChoice = days.length === 7 ? 'daily' : days.join() === '1,2,3,4,5' ? 'weekdays' : 'custom'
  const interval = intervals.find(option => option.value === minute)
  if (interval && date === '*' && (hour === '*' || /^\d+-\d+$/.test(hour))) {
    const hours = hour === '*' ? null : { start: Math.min(...parsed.hours), end: Math.max(...parsed.hours) + 1 }
    return { cadence: interval.value, on, days: on === 'custom' ? days : [], hours, time: '', monthDay: '1' }
  }
  if (parsed.minutes.size !== 1 || parsed.hours.size !== 1) return
  const time = [Math.min(...parsed.hours), Math.min(...parsed.minutes)].map(n => String(n).padStart(2, '0')).join(':')
  if (date === '*') return { cadence: on, on, days: on === 'custom' ? days : [], hours: null, time, monthDay: '1' }
  if (weekday === '*' && parsed.days.size === 1)
    return { cadence: 'monthly' as const, on: 'daily' as const, days: [], hours: null, time, monthDay: String(Math.min(...parsed.days)) }
}

export function dayChoiceLabel(on: DayChoice, days?: number[]) {
  if (on === 'custom') return days?.length ? days.map(day => DAY_SHORT[day]).join(', ') : 'Choose days'
  return on === 'weekdays' ? 'Weekdays' : 'Every day'
}

export function cronLabel(cron: string) {
  const pattern = schedulePattern(cron)
  if (!pattern) return scheduleInWords(cron)
  const { cadence, on, days, hours, time, monthDay } = pattern
  if (cadence === 'monthly') return `Monthly on day ${monthDay} at ${managedClock(time)}`
  const dayLabel = dayChoiceLabel(on, days)
  if (time) return `${dayLabel} at ${managedClock(time)}`
  const frequency = intervals.find(option => option.value === cadence)!.label
  const window = hours ? ` from ${hourLabel(hours.start)} until ${hourLabel(hours.end)}` : ''
  return frequency + window + (on === 'daily' ? '' : ' · ' + dayLabel)
}
