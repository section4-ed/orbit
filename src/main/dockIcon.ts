import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { errorMessage } from '../shared/errors'
import { setupDone } from '../shared/sending'
import { getSetting, setSetting } from './store/settings'

const run = promisify(execFile)
const repairPin = () => run(join(process.resourcesPath, 'bin', 'orbit-dock'))

// Keep this revision in sync with the per-account record in OrbitDock.swift.
const pinRevision = 'pin-v2'

export async function refreshVortexIcon(db: DatabaseSync, release: 'first' | 'returning', repair: () => Promise<unknown> = repairPin): Promise<void> {
  const key = 'orbit.vortexIcon'
  try {
    const state = getSetting(db, key)
    if (state === pinRevision) return
    // Before release notes, even a quit partway through setup left a record. Fresh installs only need the marker.
    if (release === 'returning' || getSetting(db, 'orbit.lastQuitAt') !== null || setupDone((k) => getSetting(db, k))) {
      await repair()
    }
    if (db.isOpen) setSetting(db, key, pinRevision)
  } catch (err) {
    console.warn(`[orbit] could not refresh the Dock icon: ${errorMessage(err)}`)
  }
}
