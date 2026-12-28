import { objectSpans } from './objectSpans'
import { parsePortableDefinition } from './portableAgents'

/** A standalone exported definition goes to local review. Prose around an example is an interview. */
export function submittedDefinition(message: string) {
  const text = message.trim()
  const json = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text)?.[1]?.trim() ?? text
  if (!json.startsWith('{')) return
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    // A question can contain an example, including an invalid one. Truncated or repeated
    // exports without a question must stay local, even with escaped JSON property names.
    const first = objectSpans(json).next().value
    if (first && /^[\s,.:;!?–—-]*\p{L}/u.test(json.slice(first.length))) return
    const decoded = json.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    if (!/"schemaVersion"\s*:/.test(decoded)) return
    throw new Error('Check the JSON in the agent definition.')
  }
  if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'schemaVersion')) return parsePortableDefinition(raw)
}
