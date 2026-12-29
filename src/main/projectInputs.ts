export const NAME_MAX = 160
export const URL_MAX = 512

// A local shortcut. No connector credentials, query parameters, fragments or redirects.
export const linearUrlPattern = /^https:\/\/linear\.app\/([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\/project\/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-([0-9A-Fa-f]+)$/

export function linearKey(url: unknown): string {
  const match = typeof url === 'string' && url.length <= URL_MAX && linearUrlPattern.exec(url)
  if (!match || match[0] !== url) throw new Error('Use the exact HTTPS URL of an existing Linear project.')
  // Titles can change without changing the external project identity.
  return (match[1] + '/' + match[2]).toLowerCase()
}

export function projectName(value: unknown): string {
  if (typeof value !== 'string' || value.length > NAME_MAX * 2 || [...value].length > NAME_MAX ||
    !value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value))
    throw new Error('Use a project name of up to ' + NAME_MAX + ' characters on one line.')
  return value.trim()
}
