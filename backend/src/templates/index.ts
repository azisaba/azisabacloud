import type { Connection } from '../db.ts'
import type { Catalog } from '../catalog.ts'
import type { SpecField } from '../container-spec.ts'
import type { Capability, Placement } from '../container-store.ts'
import type { Resource } from '../kubernetes.ts'
import type { Collection, NetworkRule, Profile, RenderContext } from '../render.ts'
import { minecraft } from './minecraft.ts'

export interface EnvVar {
  name: string
  value?: string
  valueFrom?: unknown
}

/** What a managed template adds to the main container of the Pod. */
export interface Contribution {
  image: string
  command?: string[]
  args?: string[]
  env: EnvVar[]
  ports?: { name: string; containerPort: number }[]
  readinessProbe?: object
  initContainers?: object[]
  labels?: Record<string, string>
  annotations?: Record<string, string>
}

export interface CreateContext {
  catalog: Catalog
  containerId: string
  placement: Placement
  owner: { id: string; username: string }
}

/** Connection details the API layer resolves for a console command. */
export interface ConsoleTarget {
  host: (suffix?: string) => string
  secret: (suffix?: string) => Promise<string>
}

/**
 * A managed template. It fixes part of the container spec, contributes Pod settings, and may add
 * capabilities. Presets and custom containers have no driver.
 */
export interface TemplateDriver<Config = unknown> {
  id: string
  label: string
  description: string
  capabilities: Capability[]
  profile: Profile
  lockedSpec: SpecField[]
  reservedEnv: (name: string) => boolean
  /** Extra fields for the template entry of GET /catalog, or undefined to hide the template. */
  catalogEntry(catalog: Catalog): Record<string, unknown> | undefined
  /** Validates `templateConfig` on creation. */
  create(input: unknown, ctx: CreateContext): Config
  /** Records template data outside the containers table, inside the creation transaction. */
  onCreate?(db: Connection, containerId: string, config: Config, ownerId: string): Promise<void>
  /** Validates a partial `templateConfig` from the settings API. */
  patch(current: Config, input: unknown): Config
  /** templateConfig as returned by the settings API. */
  settings(config: Config): Record<string, unknown>
  /** The image this template runs, for display. */
  image(config: Config): string
  /** Template details in the container list and detail responses. */
  publicView(config: Config): Record<string, unknown>
  render(ctx: RenderContext): Contribution
  ingress(ctx: RenderContext): NetworkRule[]
  /** Additional namespaced resources, created with the container and deleted with it. */
  resources(ctx: RenderContext, password: () => string): { collection: Collection; resource: Resource }[]
  console?(target: ConsoleTarget, command: string): Promise<string>
}

// Built on first use: drivers import modules that import this registry.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let registry: Map<string, TemplateDriver<any>> | undefined
const drivers = () => registry ??= new Map([minecraft].map((driver) => [driver.id, driver]))

export function driverFor(template: string | null): TemplateDriver | undefined {
  return template === null ? undefined : drivers().get(template)
}

export function allDrivers(): TemplateDriver[] {
  return [...drivers().values()]
}
