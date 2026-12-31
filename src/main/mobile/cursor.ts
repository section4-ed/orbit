import { createHmac, randomBytes } from 'node:crypto'

const key = randomBytes(32)

export function cursor(scope: unknown, ...values: number[]) {
  const data = values.join('.')
  const mac = createHmac('sha256', key).update(JSON.stringify([scope, data])).digest('base64url')
  return data + '.' + mac
}

export function decodeCursor(scope: unknown, token: unknown, count: number) {
  if (typeof token !== 'string' || token.length > 150) return
  const values = token.split('.').slice(0, -1).map(Number)
  if (values.length !== count || values.some(n => !Number.isSafeInteger(n) || n < 0)) return
  if (cursor(scope, ...values) === token) return values
}
