import { useCallback, useRef, useState } from 'react'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { dayStorageKey, dayWorkingHoursKey, emptyDayStorage, PLAN_DAY_CHANGE, type DayStorage, type PlanDayBridge } from '../../shared/planStorage'
import { useCovered } from '../state/covered'
import { useBridgeRead } from '../state/useBridgeRead'

export { alignDayAccount, dayStorageKey, dayWorkingHoursKey, type DayStorage } from '../../shared/planStorage'

export interface DaySelection {
  day: string
  id?: string
  meetingOnly?: boolean
}

export const dayNotesKey = 'orbit.plan.notes.v1'
export const dayScrollKey = 'orbit.plan.scroll.v1'

export function readDayLocal<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}

export async function savedDay(api?: PlanDayBridge) {
  return api ? (await api.read()).data : readDayLocal<DayStorage | null>(dayStorageKey, null)
}

export function writeDayLocal<T>(key: string, value: T): boolean {
  try {
    const json = JSON.stringify(value)
    localStorage.setItem(key, json)
    if (key === dayStorageKey) void window.orbit?.mobile?.updateWork?.('plan', json)
    if (key === dayWorkingHoursKey) void window.orbit?.mobile?.updateWork?.('hours', json)
    return true
  } catch {
    return false
  }
}

const planChanged = (event: ChangeEvent) => event.kind === 'settings' && event.key === PLAN_DAY_CHANGE
const noChanges: OrbitBridge['onChange'] = () => () => {}
const unavailable = { revision: 0, data: emptyDayStorage() }

export function usePlanStorage(api?: PlanDayBridge, onChange = noChanges) {
  const covered = useCovered()
  const [local, setLocal] = useState(() => api ? emptyDayStorage() : readDayLocal(dayStorageKey, emptyDayStorage()))
  const [own, setOwn] = useState<typeof unavailable>()
  const [error, setError] = useState(false)
  const read = useCallback(async () => {
    if (!api || document.hidden) throw new Error('Plan read paused.')
    const record = await api.read()
    if (document.hidden) throw new Error('Plan read paused.')
    return record
  }, [api])
  const saved = useBridgeRead(onChange, read, planChanged, { paused: covered || !api, retryFallback: unavailable })
  const current = own && own.revision >= (saved?.revision ?? 0) ? own : saved
  const latest = useRef(current)
  if (current && (!latest.current || current.revision >= latest.current.revision)) latest.current = current

  function save(update: (data: DayStorage) => DayStorage | undefined, finished?: () => void): void {
    if (!api) {
      const next = update(local)
      if (!next) return
      if (!writeDayLocal(dayStorageKey, next)) { setError(true); return }
      setLocal(next)
      finished?.()
      return
    }
    const commit = async () => {
      // A claim can land while a manual dialog is open. Reapply only the user's edit to the winning revision.
      for (let attempt = 0; attempt < 2; attempt++) {
        const record = latest.current
        if (!record?.revision) break
        const next = update(record.data)
        if (!next) return
        const result = await api.save(record.revision, next)
        if (!latest.current || result.record.revision >= latest.current.revision) {
          latest.current = result.record
          setOwn(result.record)
        }
        if (result.saved) { setError(false); finished?.(); return }
      }
      setError(true)
    }
    void commit().catch(() => setError(true))
  }

  return { data: current?.data ?? local, ready: !api || Boolean(current?.revision), error: error || current === unavailable, save }
}

interface DayScroll {
  rail: number
  middle: number
  workspace: number
  schedule: number
}

const scrollOffset = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0

export function readDayScroll(): DayScroll | null {
  try {
    const saved: Partial<DayScroll> | null = JSON.parse(sessionStorage.getItem(dayScrollKey) ?? 'null')
    if (!saved) return null
    return {
      rail: scrollOffset(saved.rail),
      middle: scrollOffset(saved.middle),
      workspace: scrollOffset(saved.workspace),
      schedule: scrollOffset(saved.schedule),
    }
  } catch {
    return null
  }
}

export function writeDayScroll(scroll: DayScroll): void {
  try {
    sessionStorage.setItem(dayScrollKey, JSON.stringify(scroll))
  } catch {
    // The view is still usable if its scroll position cannot be saved.
  }
}
