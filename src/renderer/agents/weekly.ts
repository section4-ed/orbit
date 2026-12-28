import { useMemo, useState } from 'react'
import { assumptionsKey, defaults, readAssumptions, type Assumptions, type Summary } from '../../shared/agentWeekly'
import { formatHours } from '../../shared/schedule'
import { formatUsd } from '../../shared/cost'

export { summarize, returnOnCost, type Summary, type Entry } from '../../shared/agentWeekly'

function load(): Assumptions {
  try { return readAssumptions(localStorage.getItem(assumptionsKey)) }
  catch { return defaults() }
}

export function useAssumptions(start: number) {
  const [values, set] = useState(load)
  const [failed, setFailed] = useState(false)
  return useMemo(() => {
    function save(next: Assumptions) {
      next.useful = Object.fromEntries(Object.entries(next.useful).filter(([, at]) => at >= start))
      set(next)
      try {
        const json = JSON.stringify(next)
        localStorage.setItem(assumptionsKey, json)
        void window.orbit?.mobile?.updateWork?.('assumptions', json)
        setFailed(false)
      } catch { setFailed(true) }
    }
    return {
      values, failed,
      metric: (id: string, metric: string) => save({ ...values, metrics: { ...values.metrics, [id]: metric } }),
      rate: (rate: number) => save({ ...values, rate }),
      minutes: (id: string, minutes: number) => save({ ...values, minutes: { ...values.minutes, [id]: minutes } }),
      confirm: (id: string, at: number, checked: boolean) => {
        const useful = { ...values.useful }
        if (checked) useful[id] = at
        else delete useful[id]
        save({ ...values, useful })
      },
      reset: () => save({ ...defaults(), useful: values.useful, metrics: values.metrics }),
    }
  }, [values, failed, start])
}

export type Controls = ReturnType<typeof useAssumptions>
export const hours = (ms: number | null) => ms === null ? '—' : formatHours(ms)
export const dollars = (usd: number | null) => usd === null ? '—' : formatUsd(usd)
export const outcomes = (n: number) => n === 1 ? '1 useful outcome' : `${n} useful outcomes`
export function activity(s: Summary, noun: 'attempt' | 'run' = 'attempt') {
  const count = noun === 'run' ? s.runs : s.count
  if (!count) return s.partial ? `No recent ${noun}s` : `No ${noun}s this week`
  return `${count} ${s.partial ? 'recent ' : ''}${noun}${count === 1 ? '' : 's'}`
}
