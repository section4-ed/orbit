import { execFile } from 'node:child_process'
import { basename, join } from 'node:path'
import { MAX_ATTACHMENTS, MAX_IMAGE_BYTES } from '../../shared/attachments'
import { isRecord } from '../../shared/guards'
import { savedImage } from '../attachments'
import { readImageFile } from '../localImages'
import { attachmentsDir } from '../paths'
import { stmt } from '../store/db'
import { cursor, decodeCursor } from './cursor'
import type { MobileDeps } from './run'

// Only the stored attachment on a message can authorize a read. Never resolve
// paths in Markdown, tool output, or fields supplied by the phone.
function storedPath(file: unknown) {
  if (!isRecord(file) || typeof file.path !== 'string') return
  const saved = savedImage(basename(file.path))
  if (saved && saved.mediaType === file.mediaType && file.path === join(attachmentsDir(), saved.name)) return file.path
}

const scope = (session: string, revision: number | undefined, history: boolean) => ['image', session, revision, history]

export function imageReferences(session: string, revision: number | undefined, seq: number, files: unknown, history = false) {
  if (!Array.isArray(files)) return
  const photos = files.slice(0, MAX_ATTACHMENTS).flatMap((file, index) => {
    if (!storedPath(file)) return []
    return [{ id: cursor(scope(session, revision, history), seq, index),
      ...(history ? { history: true } : {}),
      ...(typeof file.imageDigest === 'string' && file.imageDigest.length === 44 ? { digest: file.imageDigest } : {}) }]
  })
  return photos.length ? photos : undefined
}

export function imageRenderer(bin: string) {
  return (bytes: Buffer, full: boolean) => new Promise<Buffer | undefined>(resolve => {
    const proc = execFile(join(bin, 'orbit-image-preview'), [full ? 'full' : 'thumbnail'],
      { encoding: 'buffer', maxBuffer: MAX_IMAGE_BYTES, timeout: 8000, env: { TMPDIR: process.env.TMPDIR } },
      (error, data) => resolve(!error && data.length ? data : undefined))
    proc.stdin?.on('error', () => resolve(undefined))
    proc.stdin?.end(bytes)
  })
}

export async function mobileImage(deps: MobileDeps, run: string, raw: Record<string, unknown>, current: () => boolean) {
  const unavailable = { status: 'unavailable' }
  const revision = deps.controlRevision?.()
  const { generation, text } = raw
  if (typeof raw.session !== 'string' || !deps.renderImage || (text !== 'thumbnail' && text !== 'full' && text !== 'check') ||
      Object.keys(raw).some(k => !['action', 'session', 'generation', 'text', 'includeDone'].includes(k))) return unavailable
  const live = decodeCursor(scope(raw.session, revision, false), generation, 2)
  const position = live ?? (deps.interactive?.() ? decodeCursor(scope(raw.session, revision, true), generation, 2) : undefined)
  if (!position) return unavailable
  const valid = () => current() && revision === deps.controlRevision?.() && (!!live || deps.interactive?.() === true)
  if (text === 'check') return { status: valid() ? 'ok' : 'unavailable' }
  const row = stmt(deps.db, `SELECT json_extract(payload, '$.images') AS files FROM events
    WHERE run_id = ? AND seq = ? AND type = 'message'`).get(run, position[0]!)
  if (typeof row?.files !== 'string') return unavailable
  const path = storedPath(JSON.parse(row.files)[position[1]!])
  if (!path) return unavailable
  const bytes = await readImageFile(path, MAX_IMAGE_BYTES).catch(() => null)
  if (!bytes || !valid()) return unavailable
  const data = await deps.renderImage(bytes, text === 'full')
  if (!data || data.length > MAX_IMAGE_BYTES || !valid()) return unavailable
  return { status: 'ok', imageData: data.toString('base64') }
}
