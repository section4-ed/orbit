// Optional companion to the existing full-access declarations. Validate every guest reply.
import type { Connection, ProjectCall, ProjectMethod, ViewEntry } from './orbit-projects-v0.0.2'

export type Grant = 'sessions.cardData' | 'sessions.interactive' | 'connectors.read:provider-reads'
export type CardConnection = Pick<Connection, 'identity' | 'sessions' | 'capabilities'>
export type ReaderConnection = Pick<Connection, 'identity' | 'provider' | 'capabilities'>
export type OrganizerConnection = Omit<Connection, 'provider' | 'viewCache'>
export type CombinedReadConnection = CardConnection & ReaderConnection
export type CardMethod = 'connect' | 'snapshot' | 'waitCards' | 'cardChanges'
export type ReaderMethod = 'connect' | 'read' | 'changeConnection'
export type OrganizerMethod = CardMethod | 'save' | 'open' | 'labels' | 'close'

type AllowedCall<M extends ProjectMethod, C = ProjectCall> =
  C extends [infer Method, ...infer Args] ? [Method & M] extends [never] ? never : [Method & M, ...Args] : never
export type RestrictedView<M extends ProjectMethod> = {
  views: { onOpen(receive: (entry: ViewEntry) => void): () => void }
  projects: { call(...args: AllowedCall<M>): Promise<unknown> }
}
