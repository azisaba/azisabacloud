import type { ContainerSpec } from './container-spec.ts'

export interface MinecraftVersion {
  version: string
  imageTag: string
  paperBuild: number
  paperDownloadUrl?: string
}

export interface Plan {
  id: string
  cpu: string
  memory: string
  storage: string
}

export interface Preset {
  id: string
  label: string
  description: string
  spec: Partial<ContainerSpec>
  secretEnvNames: string[]
}

export type Engine = 'mysql' | 'mariadb' | 'redis'

export interface Catalog {
  plans: Plan[]
  minecraft: { versions: MinecraftVersion[] }
  presets: Preset[]
  images: { allowedRepositories: string[] }
  databases: Record<Engine, { defaultImage: string; allowedRepositories: string[] }>
}

/** Accepts `repository:tag` or `repository@sha256:digest` where repository is listed exactly. */
export function allowedImage(image: string, repositories: readonly string[]) {
  return repositories.some((repository) => image.startsWith(repository)
    && /^(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/.test(image.slice(repository.length)))
}

export const repositoryPattern = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9][a-z0-9._/-]*$/
