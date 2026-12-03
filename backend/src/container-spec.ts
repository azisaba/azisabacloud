import { allowedImage } from './catalog.ts'
import { ApiError } from './errors.ts'

export const specFields = ['image', 'command', 'args', 'env', 'mountPath', 'runAsUser', 'runAsGroup'] as const
export type SpecField = typeof specFields[number]

/** The user-controlled part of a container. Fields locked by a managed template are not stored. */
export interface ContainerSpec {
  image?: string
  command?: string[]
  args?: string[]
  env: Record<string, string>
  mountPath: string
  runAsUser: number
  runAsGroup: number
}

export const defaultSpec: ContainerSpec = { env: {}, mountPath: '/data', runAsUser: 1000, runAsGroup: 1000 }

export const limits = {
  listItems: 64,
  listItemLength: 4096,
  envCount: 100,
  envValueBytes: 32 * 1024,
  envTotalBytes: 512 * 1024,
}

/** Names the platform injects into every container. */
export const platformEnvPrefix = 'AZCLOUD_'
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/
const forbiddenMounts = ['/proc', '/sys', '/dev']

const invalid = (message: string) => new ApiError(400, 'invalid_input', message)

export interface SpecRules {
  locked: readonly SpecField[]
  reservedEnv: (name: string) => boolean
  allowedRepositories: readonly string[]
}

export function validEnvName(name: string, reserved: (name: string) => boolean) {
  return envName.test(name) && !name.toUpperCase().startsWith(platformEnvPrefix) && !reserved(name)
}

function stringList(value: unknown, field: string) {
  if (!Array.isArray(value) || value.length > limits.listItems
    || !value.every((item) => typeof item === 'string' && item.length <= limits.listItemLength && !item.includes('\0'))) {
    throw invalid(`${field} must be a list of up to ${limits.listItems} strings of up to ${limits.listItemLength} characters`)
  }
  return value as string[]
}

function id(value: unknown, field: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65535) {
    throw invalid(`${field} must be an integer from 1 to 65535`)
  }
  return value as number
}

export function envBytes(env: Record<string, string>) {
  return Object.entries(env).reduce((total, [name, value]) => total + Buffer.byteLength(name) + Buffer.byteLength(value), 0)
}

function environment(value: unknown, rules: SpecRules) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('env must be an object of strings')
  const entries = Object.entries(value)
  if (entries.length > limits.envCount) throw invalid(`env accepts up to ${limits.envCount} variables`)
  for (const [name, item] of entries) {
    if (!validEnvName(name, rules.reservedEnv)) throw invalid(`Environment variable name is not allowed: ${name.slice(0, 64)}`)
    if (typeof item !== 'string' || Buffer.byteLength(item) > limits.envValueBytes || item.includes('\0')) {
      throw invalid(`Environment variable ${name} must be a string of up to ${limits.envValueBytes} bytes`)
    }
  }
  const env = Object.fromEntries(entries) as Record<string, string>
  if (envBytes(env) > limits.envTotalBytes) throw invalid('Environment variables are too large')
  return env
}

function mountPath(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('/') || /[\0\\]/.test(value)) {
    throw invalid('mountPath must be an absolute path')
  }
  const parts = value.split('/').slice(1)
  if (value === '/' || parts.some((part) => !part || part === '.' || part === '..')
    || forbiddenMounts.some((root) => value === root || value.startsWith(root + '/'))) {
    throw invalid('mountPath is not allowed')
  }
  return value
}

/**
 * Validates a partial spec and merges it into `base`. Unknown fields and locked fields are rejected.
 */
export function mergeSpec(base: ContainerSpec, input: unknown, rules: SpecRules): ContainerSpec {
  if (input === undefined) return base
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('spec must be an object')
  const spec: ContainerSpec = { ...base, env: { ...base.env } }
  for (const [field, value] of Object.entries(input)) {
    if (!(specFields as readonly string[]).includes(field)) throw invalid(`Unknown spec field: ${field.slice(0, 64)}`)
    if (rules.locked.includes(field as SpecField)) throw invalid(`spec.${field} is fixed by the template`)
    switch (field as SpecField) {
      case 'image':
        if (typeof value !== 'string' || value.length > 512 || !allowedImage(value, rules.allowedRepositories)) {
          throw invalid('Image must specify an allowed repository and a tag or digest')
        }
        spec.image = value
        break
      case 'command':
      case 'args': {
        const list = stringList(value, field)
        if (list.length) spec[field as 'command' | 'args'] = list
        else delete spec[field as 'command' | 'args']
        break
      }
      case 'env':
        spec.env = environment(value, rules)
        break
      case 'mountPath':
        spec.mountPath = mountPath(value)
        break
      case 'runAsUser':
      case 'runAsGroup':
        spec[field as 'runAsUser' | 'runAsGroup'] = id(value, field)
        break
    }
  }
  if (!rules.locked.includes('image') && !spec.image) throw invalid('spec.image is required')
  return spec
}

/** Returns only the fields a user controls, for storage and for the settings API. */
export function userSpec(spec: ContainerSpec, locked: readonly SpecField[]): Partial<ContainerSpec> {
  return Object.fromEntries(Object.entries(spec).filter(([field]) => !locked.includes(field as SpecField)))
}
