export interface SiteMessageLink {
  url: string
  snippet: string
  title?: string
  published?: boolean
}

const CONTROL = /[\p{Cc}\p{Cf}]/u
const PAIRS = { ')': '(', ']': '[', '}': '{' } as const
const MAX_URL = 2048
const MAX_LABEL = 160

/** Trim enclosing punctuation while keeping paired delimiters within the destination. */
function destinationEnd(token: string): number {
  const depth = { '(': 0, '[': 0, '{': 0 }
  for (const { 0: c, index } of token.matchAll(/[()[\]{}]/g)) {
    if (Object.hasOwn(depth, c)) depth[c as keyof typeof depth]++
    if (Object.hasOwn(PAIRS, c) && depth[PAIRS[c as keyof typeof PAIRS]]-- === 0) return index
  }
  return token.length
}

function safeHttps(raw: string): string | undefined {
  // A stripped query or fragment would still be disclosed by the verbatim jump snippet.
  const authority = raw.slice(8).split('/', 1)[0]
  if (!authority || authority.includes('@') || /[?#\\]|&[a-z]+;/i.test(raw)) return
  try {
    if (CONTROL.test(decodeURI(raw))) return
    return new URL(raw).href
  } catch {
    return
  }
}

/** Parse HTTPS destinations and keep the verbatim URL for message navigation. */
export function siteMessageLinks(text: string): SiteMessageLink[] {
  const links = new Map<string, SiteMessageLink>()
  for (const match of text.matchAll(/(?<![\w:/@=?#&%+.-])https:\/\/[^\p{Z}\r\n<>"`“”‘’]+/giu)) {
    const token = match[0]
    if (token.length > MAX_URL) continue
    const prefix = text.slice(Math.max(0, match.index - MAX_LABEL - 6), match.index)
    const angle = prefix.endsWith('<') && text[match.index + token.length] === '>'
    const end = angle ? token.length : destinationEnd(token)
    const markdown = angle ? prefix.endsWith('](<') && text[match.index + end + 1] === ')' :
      prefix.endsWith('](') && token[end] === ')'
    if (!markdown && !/^[)\]}*_'~.,:;!]*$/.test(token.slice(end))) continue
    const raw = token.slice(0, end)
    let snippet = raw
    if (!markdown && !angle) {
      snippet = raw.replace(/[.,:;!]+$/, '')
      const marker = /([*_~]+|')$/.exec(prefix)?.[1]
      if (marker && snippet.endsWith(marker)) snippet = snippet.slice(0, -marker.length)
    }
    const url = safeHttps(snippet)
    if (!url || links.has(url)) continue
    const label = markdown ? /(?<![!\\])\[([^\[\]<>*_~`\\?#]+)\]\(<?$/.exec(prefix)?.[1]?.trim() : undefined
    const title = label && label.length <= MAX_LABEL && !CONTROL.test(label) && !label.includes('://') ? label : undefined
    // A freshly deployed custom site may not have appeared in the local collection yet.
    // Require a direct site handoff beside this URL, never a keyword elsewhere in the turn.
    const lead = markdown ? prefix.slice(0, prefix.lastIndexOf('[')) : prefix
    const handoff = /(?:\b(?:published|deployed|live) (?:[\w-]+ )?site|\bsite (?:is (?:now )?)?(?:live|published|deployed))(?: at)?[\s:–—*-]*$/i
    const published = handoff.test(lead) || (!!title && handoff.test(title))
    links.set(url, { url, snippet, ...(title ? { title } : {}), ...(published && { published }) })
  }
  return [...links.values()]
}
