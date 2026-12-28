import { createPrivateKey, sign } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isAbsolute } from 'node:path'
import { closeSync, constants as fs, fstatSync, openSync, readFileSync } from 'node:fs'
import { connect, constants as http2, sensitiveHeaders, type ClientHttp2Session,
  type OutgoingHttpHeaders } from 'node:http2'

export type Push = (input: { token: string; subscription: string; key: string; event: string; notificationTitle?: string },
  signal: AbortSignal) => Promise<number>

const TOPIC = 'com.jinkxed.orbit.mobile.pilot'
const TOKEN = /^(?:[0-9a-f]{2}){16,256}$/
const SUBSCRIPTION = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/
const HEX = /^[0-9a-f]{64}$/
const REQUEST_MS = 12_000
const IDLE_MS = 60_000

function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value)
}

export function validPushRegistration(token: unknown, subscription: unknown) {
  return matches(token, TOKEN) && matches(subscription, SUBSCRIPTION)
}

export function validNotificationSubscription(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && SUBSCRIPTION.test(value.toUpperCase())
}

export function safeNotificationTitle(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024) return
  const clean = value.replace(/\s/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/g, ' ').trim()
  // Do not include local paths, including relative paths, or URLs in notification labels.
  if (!clean || /[/\\]|\b[A-Z]:\S/iu.test(clean)) return
  let title = ''
  let bytes = 0
  for (const character of clean) {
    bytes += Buffer.byteLength(character)
    if (bytes > 120) break
    title += character
  }
  return title.trimEnd()
}

function signingKey(path: string) {
  const fd = openSync(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 ||
        (st.mode & 0o077) || st.size > 16_384) return
    const key = createPrivateKey(readFileSync(fd))
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return key
  } finally {
    closeSync(fd)
  }
}

function post(client: ClientHttp2Session, headers: OutgoingHttpHeaders, body: string, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(0)
  const stream = client.request(headers)

  return new Promise<number>(resolve => {
    let status = 0
    let settled = false
    const finish = (result = 0) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      abort[Symbol.dispose]()
      resolve(result)
    }
    const cancel = () => {
      if (settled) return
      finish()
      // A pending stream must be removed before it can send headers after the handshake.
      if (stream.pending) stream.destroy()
      else stream.close(http2.NGHTTP2_CANCEL)
    }
    const deadline = setTimeout(cancel, REQUEST_MS)
    const abort = addAbortListener(signal, cancel)
    stream.once('error', () => finish())
    stream.once('aborted', () => finish())
    stream.once('close', () => finish())
    stream.once('response', response => {
      const code = response[':status']
      if (typeof code === 'number' && Number.isInteger(code) && code >= 200 && code < 600) status = code
    })
    stream.once('end', () => finish(status))
    stream.resume()
    if (signal.aborted) return cancel()
    try {
      stream.end(body)
    } catch {
      cancel()
    }
  })
}

type Connection = {
  client: ClientHttp2Session
  active: number
  idle?: ReturnType<typeof setTimeout>
}

// The sender keeps its signing key on the Mac. A registration can supply an opted-in label.
export function applePush(env = process.env, dial = connect): Push | undefined {
  const { ORBIT_APNS_KEY: path, ORBIT_APNS_KEY_ID: kid, ORBIT_APNS_TEAM: iss, ORBIT_APNS_ENV: mode } = env
  if (!path || !isAbsolute(path) || !kid || !iss || !/^[A-Z0-9]{10}$/.test(kid) || !/^[A-Z0-9]{10}$/.test(iss) ||
      (mode !== 'development' && mode !== 'production')) return
  try {
    const secret = signingKey(path)
    if (!secret) return
    const host = mode === 'production' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com'
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url')
    let issued = 0
    let bearer = ''
    let connection: Connection | undefined

    const acquire = () => {
      if (!connection || connection.client.closed || connection.client.destroyed) {
        const client = dial(host, { rejectUnauthorized: true })
        const opened: Connection = { client, active: 0 }
        const retire = () => {
          if (connection === opened) connection = undefined
          clearTimeout(opened.idle)
        }
        client.once('goaway', retire)
        client.once('close', retire)
        client.on('error', () => {
          retire()
          client.destroy()
        })
        connection = opened
      }
      clearTimeout(connection.idle)
      connection.client.ref()
      connection.active++
      return connection
    }

    const release = (used: Connection) => {
      if (--used.active > 0) return
      const { client } = used
      if (connection !== used || client.closed || client.destroyed || client.connecting) {
        if (connection === used) connection = undefined
        client.destroy()
        return
      }
      client.unref()
      used.idle = setTimeout(() => {
        if (connection === used) connection = undefined
        client.destroy()
      }, IDLE_MS)
      used.idle.unref()
    }

    return async ({ token, subscription, key, event, notificationTitle }, signal) => {
      if (signal.aborted || !validPushRegistration(token, subscription) ||
          !matches(key, HEX) || !matches(event, HEX)) return 0
      try {
        const now = Math.floor(Date.now() / 1000)
        if (!bearer || now - issued >= 3000 || issued > now) {
          const input = encode({ alg: 'ES256', kid }) + '.' + encode({ iss, iat: now })
          bearer = input + '.' + sign('sha256', Buffer.from(input), {
            key: secret, dsaEncoding: 'ieee-p1363',
          }).toString('base64url')
          issued = now
        }
        const used = acquire()
        try {
          return await post(used.client, {
            ':method': 'POST', ':path': '/3/device/' + token,
            authorization: 'bearer ' + bearer, [sensitiveHeaders]: ['authorization', ':path'],
            'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10',
            'apns-expiration': '0', 'apns-collapse-id': event,
            'content-type': 'application/json',
          }, JSON.stringify({
            aps: { alert: { title: safeNotificationTitle(notificationTitle) ?? 'Orbit', body: 'A session needs your input.' }, sound: 'default' },
            orbit: key, event, subscription,
          }), signal)
        } finally {
          release(used)
        }
      } catch {
        return 0
      }
    }
  } catch {
    return undefined
  }
}
