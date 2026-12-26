export type CleanupStatus = { state: 'offer'; count: number } | { state: 'undo'; count: number; batchId: string }
export interface CleanupReview {
  token: string
  items: { id: string; text: string; kind: 'yours' | 'check' | 'agent'; dueOn: string | null }[]
}
export interface TaskCleanupApi {
  review(): Promise<CleanupReview>
  dismiss(token: string, ids: string[]): Promise<void>
  keep(): Promise<void>
  undo(batchId: string): Promise<void>
  finish(batchId: string): Promise<void>
}
