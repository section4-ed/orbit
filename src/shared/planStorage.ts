import { dayAccountKey, sameCalendarAccount, type DayAccount, type DayMeeting, type DaySnapshot } from './planDay'

export interface DayStorage {
  accounts: DayAccount[]
  active: string | null
  revoked: { key: string; at: number; identities: DayAccount['identities'] }[]
  adHoc: DayMeeting[]
}

export interface PlanDayRecord {
  revision: number
  data: DayStorage
}

export interface PlanDayBridge {
  read(): Promise<PlanDayRecord>
  save(revision: number, data: DayStorage): Promise<{ saved: boolean; record: PlanDayRecord }>
}

export const emptyDayStorage = (): DayStorage => ({ accounts: [], active: null, revoked: [], adHoc: [] })
export const dayStorageKey = 'orbit.plan.day.v1'
export const dayWorkingHoursKey = 'orbit.plan.hours.v1'
export const PLAN_DAY_CHANGE = 'plan.day'

// Resolve both manual and scheduled reads to the stored key before checking exclusions or revocation.
export function alignDayAccount(snapshot: DaySnapshot, data: DayStorage): DaySnapshot {
  const key = dayAccountKey(snapshot.account)
  const saved = data.active && sameCalendarAccount(data.active, key) ? data.active
    : data.accounts.find(item => sameCalendarAccount(item.key, key))?.key
      ?? data.revoked.find(item => sameCalendarAccount(item.key, key))?.key
  if (!saved || saved === key) return snapshot
  return { ...snapshot, account: { ...snapshot.account, provider: JSON.parse(saved)[0] } }
}
