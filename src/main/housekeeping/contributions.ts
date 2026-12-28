import { topicKinds, type TopicKind } from '../../shared/linkedWork'

export const roles = ['investigated', 'changed', 'verified', 'created', 'planned'] as const
export type Contribution = { role: typeof roles[number] } & Partial<Record<TopicKind, string>>

export const normalizeTopic = (name: string) => name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()

// Model text is evidence for navigation only. Accept short, literal names from
// the exact sanitized excerpt. Never use a model-provided ID, path or URL.
export function contributions(value: unknown, excerpt: string): Contribution[] {
  if (!Array.isArray(value) || value.length > 4) return []
  const source = normalizeTopic(excerpt)
  const result: Contribution[] = []
  for (const item of value) {
    if (!item || !roles.includes(item.role)) continue
    const part: Contribution = { role: item.role }
    for (const kind of topicKinds) {
      const raw = item[kind]
      if (typeof raw !== 'string' || raw.length > 64) continue
      const literal = raw.normalize('NFKC').trim()
      // A generic descriptor in the excerpt is optional in the model's answer.
      const name = kind === 'product' ? literal.replace(/ (?:app|application|repository)$/, '') : literal
      if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} +&.-]{1,63}$/u.test(name) || !/\p{L}/u.test(name)) continue
      const key = normalizeTopic(name)
      if (/\d{7}|[\p{L}\d]{25}/u.test(key) || /^(project|task|fix|audit|test|bug|issue|review|app|work|performance|update|user|assistant|none|null)$/.test(key)) continue
      const pattern = new RegExp('(?<![\\p{L}\\p{N}@/])' + key.replace(/[.+]/g, '\\$&') + '(?![\\p{L}\\p{N}@/]|\\.\\p{L})', 'u')
      const match = pattern.exec(source)
      if (!match) continue
      const prefix = source.slice(0, match.index)
      const suffix = source.slice(match.index + key.length)
      // An explicit tool-use instruction is insufficient evidence of work on that tool.
      if (/\b(?:use|used|using) (?:the )?$/u.test(prefix) && /^(?: app| application)? (?:to|for) /u.test(suffix)) continue
      // Do not coalesce separate efforts when the model drops a qualifier.
      if (kind === 'project' && (/(?:^|\s)(?:spring|summer|autumn|fall|winter|q[1-4]|20\d{2}|v\d+(?:\.\d+)*|\d+(?:\.\d+)+) $/u.test(prefix) ||
          /^ (?:q[1-4]|20\d{2}|v\d+(?:\.\d+)*|\d+(?:\.\d+)+)\b/u.test(suffix))) continue
      part[kind] = name
    }
    if (topicKinds.some(kind => part[kind])) result.push(part)
  }
  return result
}
