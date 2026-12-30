// Pairing material stays in the Mac helper. The renderer only sees the grant's state.
export type MobileState = 'unavailable' | 'off' | 'pairing' | 'restoring' | 'offline' | 'home' | 'session'
// retrying: a restoring connection waiting to try again by itself after the phone helper stopped; Reconnect tries now.
export interface MobileStatus { state: MobileState; revision: number; interactive?: boolean; workEnabled?: boolean; extended?: boolean; replyDrafts?: boolean; planReviews?: boolean; retrying?: boolean }
export type MobileAction = 'enableControls' | 'disableControls' | 'pair' | 'cancel' | 'reconnect' | 'revoke'

/** Orbit Home pairing on this Mac, separate from providers’ own phone connections. */
export interface MobileSurface {
  mobile: {
    /** In-memory snapshots for Work. Only the paired Mac controls what the phone can request. */
    onLinksChanged?(handler: (urls: string[]) => void): void
    updateWork?(kind: 'plan' | 'groups' | 'hours' | 'assumptions', json: string | null): Promise<void>
    status(): Promise<MobileStatus>
    act(action: MobileAction, revision: number): Promise<void>
  }
}
