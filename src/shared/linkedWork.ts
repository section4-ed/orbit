import type { OrbitTarget } from './orbitLinks'

export type NonSessionKind = Exclude<OrbitTarget['kind'], 'session'>

export type LinkedWorkSource = 'manual' | 'agent'

export interface LinkedWork {
  url: string
  source: LinkedWorkSource
}

/** A fact supplied by the owning store. It has no editable link row. */
export interface WorkRelation {
  url: string
  label: string
}

export type WorkNeighbor = LinkedWork | WorkRelation

export const topicKinds = ['product', 'area', 'project', 'problem'] as const
export type TopicKind = typeof topicKinds[number]
export interface WorkTopics {
  topics: { id: string; name: string; kind: TopicKind; reason: string }[]
  items: { url: string; reason: string }[]
  more: boolean
}

export interface NativeProject {
  id: string
  url: string
  name: string
  linearUrl?: string
}

export type HomeProject = NativeProject & { sessions: string[]; taskIds: string[] }

export type ProjectEdit =
  | { action: 'create'; name: string; linearUrl?: string }
  | { action: 'join'; projectUrl: string }
  | { action: 'leave'; projectUrl: string }
  | { action: 'bind'; projectUrl: string; linearUrl: string | null }

export interface SessionProjects {
  projects: { id: string; name: string; context: string[]; native?: NativeProject }[]
  urls: string[]
  more: boolean
}

export interface ProjectTicket {
  uuid: string
  id: string
  url: string
  title: string
  status: string
  parent: string | null
  sessions: string[]
}

export type ProjectReader = 'codex' | 'claude'
export type ProjectTicketPage = { reader: ProjectReader; tickets: ProjectTicket[] }

export interface ProjectTicketStart {
  member: string
  activeSession: string
  projectUrl: string
  linearUrl: string
  ticket: Pick<ProjectTicket, 'uuid' | 'id' | 'url'>
}

/** Only confirmed members on this page may supply evidence for a handoff. */
export interface ProjectActivityPage {
  owners: { agent: string; session: string }[]
  deliveries: { source: string; receiver: string; report: string; attempt: string }[]
  next: number | null
}

export type ProjectRequests = Pick<import('./thread').SessionThread, 'pending' | 'blockers' | 'approvals' | 'sessionLink'> & {
  runId: string
  needsYou: boolean
  ask?: import('./thread').Thread['ask']
  recent: { id: string; blocker: string; outcome: 'answered' | 'resolved' | 'dismissed'; at: number }[]
}
