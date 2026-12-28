// @vitest-environment node
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { constants as http2, sensitiveHeaders, type connect, type OutgoingHttpHeaders } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { applePush } from '../../../src/main/mobile/apns'

const input = {
  token: 'fe'.repeat(16),
  subscription: randomUUID().toUpperCase(),
  key: 'a'.repeat(64),
  event: 'b'.repeat(64),
}

class Stream extends EventEmitter {
  pending = false
  end = vi.fn<(body: string) => void>()
  resume = vi.fn()
  close = vi.fn((_code: number) => { this.emit('close') })
  destroy = vi.fn(() => { this.emit('close') })

  respond(status: number) {
    this.emit('response', { ':status': status })
    this.emit('end')
    this.emit('close')
  }
}

class Session extends EventEmitter {
  connecting = false
  closed = false
  destroyed = false
  streams: Stream[] = []
  ref = vi.fn()
  unref = vi.fn()
  request = vi.fn((_headers: OutgoingHttpHeaders) => {
    const stream = new Stream()
    stream.pending = this.connecting
    this.streams.push(stream)
    return stream
  })
  destroy = vi.fn(() => {
    if (this.destroyed) return
    this.destroyed = true
    for (const stream of this.streams) stream.emit('close')
    this.emit('close')
  })
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-apns-test-'))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const file = join(directory, 'key.p8')
  writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  const env = {
    ORBIT_APNS_KEY: file,
    ORBIT_APNS_KEY_ID: 'EXAMPLEKEY',
    ORBIT_APNS_TEAM: 'TEAM000001',
    ORBIT_APNS_ENV: 'development',
  }
  const sessions: Session[] = []
  onTestFinished(() => { for (const session of sessions) session.destroy() })
  const dial = vi.fn((_authority: string, _options: object) => {
    const session = new Session()
    sessions.push(session)
    return session
  })
  const sender = (settings: NodeJS.ProcessEnv = env) => applePush(settings, dial as unknown as typeof connect)
  return { sender, directory, file, publicKey, env, dial, sessions }
}

it('requires an explicit environment and a private regular P-256 key file', () => {
  const h = setup()
  for (const field of Object.keys(h.env)) expect(h.sender({ ...h.env, [field]: '' })).toBeUndefined()
  expect(h.sender({ ...h.env, ORBIT_APNS_KEY: 'relative.p8' })).toBeUndefined()
  expect(h.sender({ ...h.env, ORBIT_APNS_TEAM: 'invalid' })).toBeUndefined()
  expect(h.sender({ ...h.env, ORBIT_APNS_ENV: 'Development' })).toBeUndefined()
  expect(h.sender({ ...h.env, ORBIT_APNS_KEY: h.directory })).toBeUndefined()

  chmodSync(h.file, 0o640)
  expect(h.sender()).toBeUndefined()
  chmodSync(h.file, 0o400)
  expect(h.sender()).toBeTypeOf('function')

  const symbolic = join(h.directory, 'symbolic.p8')
  symlinkSync(h.file, symbolic)
  expect(h.sender({ ...h.env, ORBIT_APNS_KEY: symbolic })).toBeUndefined()

  const hard = join(h.directory, 'hard.p8')
  linkSync(h.file, hard)
  expect(h.sender()).toBeUndefined()
  expect(h.sender({ ...h.env, ORBIT_APNS_KEY: hard })).toBeUndefined()

  rmSync(hard)
  chmodSync(h.file, 0o600)
  writeFileSync(h.file, 'invalid key')
  expect(h.sender()).toBeUndefined()
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  writeFileSync(h.file, privateKey.export({ format: 'pem', type: 'pkcs8' }))
  expect(h.sender()).toBeUndefined()
  expect(h.dial).not.toHaveBeenCalled()
})

it('posts the exact generic alert and headers and signs a verifiable ES256 JWT', async () => {
  const h = setup()
  const now = 1_765_000_000_321
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  const push = h.sender()!
  const signal = new AbortController().signal
  const withExtra = { ...input, topic: 'untrusted topic', title: 'private title', body: 'private text' }
  const first = push(withExtra, signal)
  expect(h.dial).toHaveBeenCalledExactlyOnceWith('https://api.sandbox.push.apple.com', { rejectUnauthorized: true })
  const [session] = h.sessions
  const [stream] = session.streams
  const [[headers]] = session.request.mock.calls
  const { authorization } = headers
  expect(headers).toEqual({
    ':method': 'POST', ':path': '/3/device/' + input.token,
    authorization: expect.stringMatching(/^bearer [\w.-]+$/),
    [sensitiveHeaders]: ['authorization', ':path'],
    'apns-topic': 'com.jinkxed.orbit.mobile.pilot', 'apns-push-type': 'alert',
    'apns-priority': '10', 'apns-expiration': '0', 'apns-collapse-id': input.event,
    'content-type': 'application/json',
  })
  const [[body]] = stream.end.mock.calls
  expect(JSON.parse(body)).toEqual({
    aps: { alert: { title: 'Orbit', body: 'A session needs your input.' }, sound: 'default' },
    orbit: input.key, event: input.event, subscription: input.subscription,
  })
  const jwt = String(authorization).slice('bearer '.length)
  const [header, claims, signature] = jwt.split('.')
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
  expect(decode(header)).toEqual({ alg: 'ES256', kid: h.env.ORBIT_APNS_KEY_ID })
  expect(decode(claims)).toEqual({ iss: h.env.ORBIT_APNS_TEAM, iat: Math.floor(now / 1000) })
  const bytes = Buffer.from(signature, 'base64url')
  expect(bytes).toHaveLength(64)
  expect(verify('sha256', Buffer.from(header + '.' + claims), {
    key: h.publicKey, dsaEncoding: 'ieee-p1363',
  }, bytes)).toBe(true)
  stream.respond(200)
  expect(await first).toBe(200)

  const longToken = '01'.repeat(256)
  clock.mockReturnValue(now + 2_999_000)
  const reused = push({ ...input, token: longToken }, signal)
  expect(session.request.mock.calls[1][0]).toMatchObject({ ':path': '/3/device/' + longToken, authorization })
  session.streams[1].respond(410)
  expect(await reused).toBe(410)

  clock.mockReturnValue(now + 3_000_000)
  const refreshed = push(input, signal)
  const refreshedClaims = String(session.request.mock.calls[2][0].authorization).split('.')[1]
  expect(decode(refreshedClaims).iat).toBe(Math.floor(now / 1000) + 3000)
  session.streams[2].respond(429)
  expect(await refreshed).toBe(429)
  expect(h.dial).toHaveBeenCalledTimes(1)
})

it('rejects invalid input or a pre-aborted request before dialing', async () => {
  const h = setup()
  const push = h.sender()!
  const signal = new AbortController().signal
  for (const invalid of [
    { token: '0'.repeat(30) }, { token: 'a'.repeat(33) }, { token: 'a'.repeat(514) },
    { token: 'AA'.repeat(16) }, { token: input.token + '\n' }, { token: input.token + '/x' },
    { subscription: 'a' + input.subscription.slice(1) }, { subscription: input.subscription.replaceAll('-', '') },
    { subscription: input.subscription + '\n' }, { key: 'A'.repeat(64) }, { key: 'a'.repeat(63) },
    { event: 'z'.repeat(64) }, { event: input.event + '\n' },
  ]) {
    expect(await push({ ...input, ...invalid }, signal)).toBe(0)
  }
  expect(await push(input, AbortSignal.abort())).toBe(0)
  expect(h.dial).not.toHaveBeenCalled()
})

it('uses a bounded notification label and falls back to generic copy for path-bearing labels', async () => {
  const h = setup()
  const push = h.sender()!
  const signal = new AbortController().signal
  for (const [notificationTitle, expected] of [
    ['  Review\n\u202e the draft ', 'Review the draft'],
    ['🧪'.repeat(70), '🧪'.repeat(30)],
    ['Inspect /synthetic/private', 'Orbit'],
    ['relative\\private\\file', 'Orbit'],
    ['\u202e\u0000', 'Orbit'],
  ]) {
    const result = push({ ...input, notificationTitle }, signal)
    const stream = h.sessions[0]!.streams.at(-1)!
    const body = stream.end.mock.calls[0]![0]
    expect(Buffer.byteLength(body)).toBeLessThan(4096)
    expect(JSON.parse(body)).toEqual({
      aps: { alert: { title: expected, body: 'A session needs your input.' }, sound: 'default' },
      orbit: input.key, event: input.event, subscription: input.subscription,
    })
    stream.respond(200)
    expect(await result).toBe(200)
  }
})

it('cancels one active stream and preserves concurrent sends on the same connection', async () => {
  const h = setup()
  const push = h.sender({ ...h.env, ORBIT_APNS_ENV: 'production' })!
  const controller = new AbortController()
  const canceled = push(input, controller.signal)
  const accepted = push(input, new AbortController().signal)
  const [session] = h.sessions
  const [first, second] = session.streams
  controller.abort('synthetic cancellation')
  expect(await canceled).toBe(0)
  expect(first.close).toHaveBeenCalledExactlyOnceWith(http2.NGHTTP2_CANCEL)
  expect(second.close).not.toHaveBeenCalled()
  expect(session.destroy).not.toHaveBeenCalled()
  second.respond(200)
  expect(await accepted).toBe(200)
  expect(h.dial).toHaveBeenCalledExactlyOnceWith('https://api.push.apple.com', { rejectUnauthorized: true })
})

it('discards canceled requests before a shared connection finishes its handshake', async () => {
  const h = setup()
  h.dial.mockImplementationOnce(() => {
    const session = new Session()
    session.connecting = true
    h.sessions.push(session)
    return session
  })
  const push = h.sender()!
  const controller = new AbortController()
  const canceled = push(input, controller.signal)
  const accepted = push(input, new AbortController().signal)
  const [session] = h.sessions
  const [first, second] = session.streams
  controller.abort()
  expect(await canceled).toBe(0)
  expect(first.destroy).toHaveBeenCalledTimes(1)
  expect(first.close).not.toHaveBeenCalled()
  expect(session.destroy).not.toHaveBeenCalled()

  session.connecting = false
  second.pending = false
  second.respond(200)
  expect(await accepted).toBe(200)
  expect(h.dial).toHaveBeenCalledTimes(1)
})

it('bounds in-flight and idle lifetimes and clears deadlines on completion', async () => {
  const h = setup()
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const push = h.sender()!
  const signal = new AbortController().signal
  const pending = push(input, signal)
  const [session] = h.sessions
  await vi.advanceTimersByTimeAsync(12_000)
  expect(await pending).toBe(0)
  expect(session.streams[0].close).toHaveBeenCalledExactlyOnceWith(http2.NGHTTP2_CANCEL)
  expect(vi.getTimerCount()).toBe(1)

  const sent = push(input, signal)
  session.streams[1].respond(200)
  expect(await sent).toBe(200)
  expect(vi.getTimerCount()).toBe(1)
  await vi.runOnlyPendingTimersAsync()
  expect(session.destroy).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)

  const next = push(input, signal)
  expect(h.dial).toHaveBeenCalledTimes(2)
  h.sessions[1].streams[0].respond(200)
  expect(await next).toBe(200)
})

it('drains an in-flight request on GOAWAY and reconnects after a session error', async () => {
  const h = setup()
  const push = h.sender()!
  const signal = new AbortController().signal
  const draining = push(input, signal)
  const [retired] = h.sessions
  retired.emit('goaway', http2.NGHTTP2_NO_ERROR)
  const failed = push(input, signal)
  expect(h.dial).toHaveBeenCalledTimes(2)
  retired.streams[0].respond(200)
  expect(await draining).toBe(200)
  expect(retired.destroyed).toBe(true)
  const sameConnection = push(input, signal)
  const current = h.sessions[1]
  expect(h.dial).toHaveBeenCalledTimes(2)
  current.emit('error', new Error('synthetic session error'))
  expect(await Promise.all([failed, sameConnection])).toEqual([0, 0])

  const recovered = push(input, signal)
  expect(h.dial).toHaveBeenCalledTimes(3)
  h.sessions[2].streams[0].respond(503)
  expect(await recovered).toBe(503)
})

it('returns zero on synchronous dial or request errors and asynchronous stream failures', async () => {
  const h = setup()
  const push = h.sender()!
  const signal = new AbortController().signal
  const error = new Error('synthetic transport failure')
  h.dial.mockImplementationOnce(() => { throw error })
  expect(await push(input, signal)).toBe(0)

  const failed = push(input, signal)
  const [session] = h.sessions
  session.streams[0].emit('error', error)
  expect(await failed).toBe(0)

  const interrupted = push(input, signal)
  session.streams[1].emit('response', { ':status': 200 })
  session.streams[1].emit('aborted')
  expect(await interrupted).toBe(0)

  session.request.mockImplementationOnce(() => { throw error })
  expect(await push(input, signal)).toBe(0)
  expect(h.dial).toHaveBeenCalledTimes(2)
})
