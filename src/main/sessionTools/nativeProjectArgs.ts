import type { ProjectEdit } from '../../shared/linkedWork'
import { linearKey, linearUrlPattern, NAME_MAX, projectName, URL_MAX } from '../projectInputs'
import { OPAQUE_ID } from '../../shared/orbitLinks'

const projectUrlPattern = new RegExp('^orbit://project/' + OPAQUE_ID.source.slice(1))
const keysByAction = {
  create: ['action', 'name', 'linearUrl'],
  join: ['action', 'projectUrl'],
  bind: ['action', 'projectUrl', 'linearUrl'],
} as const

export const nativeProjectSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: Object.keys(keysByAction) },
    name: { type: 'string', minLength: 1, maxLength: NAME_MAX, pattern: '\\S', description: 'Required for create.' },
    projectUrl: { type: 'string', pattern: projectUrlPattern.source, description: 'Required for join and bind. Use the exact Orbit project URL.' },
    linearUrl: { type: 'string', maxLength: URL_MAX, pattern: linearUrlPattern.source,
      description: 'Required for bind, optional for create. Create reuses the exact linked project across sessions. Verify the existing project and its scope using this session’s Linear connector first.' },
  },
}

type RequestedEdit = Extract<ProjectEdit, { action: 'create' | 'join' }> |
  { action: 'bind'; projectUrl: string; linearUrl: string }

function isExactUrl(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value.length <= URL_MAX && pattern.exec(value)?.[0] === value
}

function requireLinearUrl(value: unknown): string {
  linearKey(value)
  return value as string
}

/** Keep the provider schema flat and enforce action-specific fields in the host. */
export function requestedProjectEdit(args: Record<string, unknown>): RequestedEdit {
  const { action, name, projectUrl, linearUrl } = args
  if (action !== 'create' && action !== 'join' && action !== 'bind') throw new Error('Choose create, join or bind.')
  const keys: readonly string[] = keysByAction[action]
  if (Object.keys(args).some(key => !keys.includes(key))) throw new Error('Unexpected argument for this Orbit project action.')
  if (action === 'create') {
    const title = projectName(name)
    if (!Object.hasOwn(args, 'linearUrl')) return { action, name: title }
    return { action, name: title, linearUrl: requireLinearUrl(linearUrl) }
  }
  if (!isExactUrl(projectUrl, projectUrlPattern)) throw new Error('Use the exact Orbit project URL.')
  if (action === 'join') return { action, projectUrl }
  return { action, projectUrl, linearUrl: requireLinearUrl(linearUrl) }
}
