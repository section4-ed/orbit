import { orbitUrl, targetsIn } from '../../shared/orbitLinks'
import { TICKET_ID, wholeTicketId } from '../../shared/tickets'
import { normalizeTopic, type Contribution } from './contributions'

export type Continuity = { kind: 'task' | 'ticket' | 'behavior'; key: string }

// A deliberately small vocabulary. Store only the categories, never the words
// around them. A subject alone (especially the area name) establishes nothing.
const subjects = {
  authorization: /\b(?:approvals?|permissions?|grants?|consents?)\b/,
  draft: /\b(?:drafts?|unsent text)\b/,
  selection: /\b(?:selections?|selected items?)\b/,
  filter: /\bfilters?\b/,
  position: /\b(?:scroll (?:position|offset)|reading position)\b/,
  preference: /\b(?:settings?|preferences?)\b/,
  notification: /\b(?:notifications?|alerts?)\b/,
  attachment: /\b(?:uploads?|attachments?)\b/,
}
const conditions = {
  resume: /\b(?:(?:reconnect|restart|relaunch|reopen)(?:ed|s|ing)?|resum(?:e|es|ed|ing))\b/,
  refresh: /\b(?:refresh|reload)(?:ed|es|s|ing)?\b/,
  retry: /\b(?:retry|retries|retried|retrying)\b/,
  sync: /\bsync(?:ed|ing|s)?\b/,
}
const effects = {
  retention: /\b(?:lost|loses?|losing|forgot|forgets?|forgotten|disappear(?:ed|s)?|resets?|retain(?:ed|s)?|keeps?|kept|preserv(?:e|ed|es)|surviv(?:e|ed|es)|persist(?:ed|s)?)\b/,
  duplication: /\b(?:duplicat(?:e|ed|es|ion)|twice|doubled)\b/,
  delay: /\b(?:slow|latency|lag|stalls?|freez(?:e|es)|froze|hanging|hangs?)\b/,
}
function single(set: Record<string, RegExp>, text: string) {
  const hits = Object.keys(set).filter(key => set[key]!.test(text))
  return hits.length === 1 ? hits[0] : undefined
}

// A reference or example in passing is not a work assignment.
function directsWork(text: string, link: string) {
  const before = text.slice(0, text.indexOf(link)).trim()
  return text.includes(link) && (!before || /\b(?:follow up on|continue|work on|investigate|fix|verify|resolve|retest)(?: (?:task|issue))?$/i.test(before))
}

/** Only a single activity can safely use evidence from the entire sanitized turn. */
export function continuity(part: Contribution, excerpt: string): Continuity | undefined {
  if (!part.area || !part.product || !['investigated', 'changed', 'verified'].includes(part.role)) return
  const prose = excerpt.replace(/(?:https|orbit):\/\/\S+/gi, ' ')
  if (/\b(?:unrelated|separately|instead of|different (?:issue|bug|problem)|example|for (?:context|reference)|checklist|not related)\b/i.test(prose)) return
  const tasks = new Set(Array.from(targetsIn(excerpt)).filter(t => t.kind === 'task').map(orbitUrl))
  const tickets = new Set(excerpt.match(wholeTicketId(TICKET_ID, 'g')))
  if (tasks.size + tickets.size > 1) return
  const task = [...tasks][0]
  if (task) return directsWork(excerpt, task) ? { kind: 'task', key: task } : undefined
  const ticket = [...tickets][0]
  if (ticket) {
    // A bare issue number is not workspace evidence. Resolve the page locally.
    const urls = new Set(excerpt.match(/https:\/\/linear\.app\/[\w-]+\/issue\/[A-Z][A-Z0-9]*-\d+\b/g))
    const key = [...urls][0]
    if (urls.size === 1 && key?.endsWith('/' + ticket) && directsWork(excerpt, key)) return { kind: 'ticket', key }
    return
  }
  let text = normalizeTopic(prose)
  for (const label of [part.product, part.project]) {
    if (label) text = text.replaceAll(normalizeTopic(label), ' ')
  }
  // A component may itself be the affected subject. Remove its name
  // before reading the condition and effect or finding a more specific subject.
  const details = text.replaceAll(normalizeTopic(part.area), ' ')
  const subject = single(subjects, details) ?? single(subjects, text)
  const condition = single(conditions, details)
  const effect = single(effects, details)
  // Previously granted access persisting after revocation is the opposite
  // problem from a missing grant. Avoid joining those reports.
  if (effect === 'retention' && /\b(?:revok\w*|revocation|expired?|unwanted|unexpectedly retained|should (?:forget|clear|reset))\b/.test(details)) return
  if (subject && condition && effect) return { kind: 'behavior', key: [subject, condition, effect].join('/') }
}
