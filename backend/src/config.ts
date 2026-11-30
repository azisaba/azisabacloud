import { readFileSync } from 'node:fs'
import type { Catalog } from './app.ts'
import type { NetworkPeer, RuntimeConfig } from './provisioner.ts'
import type { Placement } from './server-store.ts'

export function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing configuration: ${name}`)
  return value
}

export function integer(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + name)
  return value
}

const label = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const domainName = (name: string) => name.length <= 253 && name.split('.').every((part) => label.test(part))

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validSelector(value: unknown) {
  return object(value) && object(value.matchLabels) && Object.keys(value.matchLabels).length > 0
    && Object.values(value.matchLabels).every((v) => typeof v === 'string')
}

function peer(value: unknown): NetworkPeer {
  if (!object(value) || !validSelector(value.namespaceSelector) || !validSelector(value.podSelector)) {
    throw new Error('NetworkPolicy peers require namespace and pod matchLabels')
  }
  return { namespaceSelector: value.namespaceSelector, podSelector: value.podSelector } as NetworkPeer
}

export function clusterConfig(): { placement: Placement; runtime: RuntimeConfig; domain: string } {
  const domain = process.env.CLUSTER_DOMAIN ?? 'cluster.local'
  const placement: Placement = {
    namespace: process.env.MINECRAFT_NAMESPACE ?? 'minecraft-azisabacloud',
    storageClass: process.env.MINECRAFT_STORAGE_CLASS ?? 'nfs-client',
    velocityPrefix: process.env.VELOCITY_NAME_PREFIX ?? 'azcloud-',
  }
  if (!label.test(placement.namespace) || !domainName(domain) || !domainName(placement.storageClass)
    || !/^[a-z0-9][a-z0-9_-]{0,26}$/.test(placement.velocityPrefix)) {
    throw new Error('Invalid Kubernetes placement or Velocity name prefix')
  }
  const kuvelNameKind = process.env.KUVEL_NAME_KIND ?? 'label'
  if (kuvelNameKind !== 'label' && kuvelNameKind !== 'annotation') throw new Error('Invalid KUVEL_NAME_KIND')
  const kuvelInitialServer = process.env.KUVEL_INITIAL_SERVER ?? 'false'
  if (kuvelInitialServer !== 'true' && kuvelInitialServer !== 'false') throw new Error('Invalid KUVEL_INITIAL_SERVER')
  const velocityOnlineMode = process.env.VELOCITY_ONLINE_MODE ?? 'true'
  if (!['true', 'false'].includes(velocityOnlineMode)) throw new Error('Invalid VELOCITY_ONLINE_MODE')
  const dbPeers = JSON.parse(process.env.DB_ADMIN_PEERS ?? '[]') as unknown
  if (!Array.isArray(dbPeers)) throw new Error('Invalid DB_ADMIN_PEERS')
  return { domain, placement, runtime: {
    forwardingSecret: { name: required('VELOCITY_SECRET_NAME'), key: process.env.VELOCITY_SECRET_KEY ?? 'secret' },
    kuvelDiscoveryKey: process.env.KUVEL_DISCOVERY_KEY ?? 'kuvel.azisaba.net/enable-server-discovery',
    kuvelDiscoveryValue: process.env.KUVEL_DISCOVERY_VALUE ?? 'true',
    kuvelNameKey: process.env.KUVEL_NAME_KEY ?? 'kuvel.azisaba.net/preferred-server-name',
    kuvelNameKind,
    kuvelInitialServer: kuvelInitialServer === 'true',
    kuvelNoSuffixKey: process.env.KUVEL_NO_SUFFIX_KEY ?? 'kuvel.azisaba.net/disable-name-suffix',
    velocityOnlineMode: velocityOnlineMode === 'true',
    filesImage: required('FILES_IMAGE'),
    dbStorageClass: required('DB_STORAGE_CLASS'),
    dbStorage: process.env.DB_STORAGE ?? '5Gi',
    operationTimeoutMs: integer('OPERATION_TIMEOUT_SECONDS', 600, 10, 3600) * 1000,
    terminationGraceSeconds: integer('GAME_TERMINATION_GRACE_SECONDS', 120, 30, 600),
    fileMaxBytes: integer('FILE_MAX_BYTES', 64 * 1024 * 1024, 1, 256 * 1024 * 1024),
    panelPeer: peer(JSON.parse(required('PANEL_PEER'))),
    velocityPeer: peer(JSON.parse(required('VELOCITY_PEER'))),
    databaseAdminPeers: dbPeers.map(peer),
  } }
}

function validPaperDownloadUrl(value: unknown) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

export function loadCatalog(): Catalog {
  return validateCatalog(JSON.parse(readFileSync(required('CATALOG_FILE'), 'utf8')) as Catalog)
}

export function validateCatalog(catalog: Catalog): Catalog {
  const legacy = new Set(['1.12.2', '1.13.2', '1.14.4', '1.15.2', '1.16.5', '1.17.1', '1.18.2', '1.19.4', '1.20.6', '1.21.11'])
  const series = new Set<string>()
  for (const entry of catalog.minecraftVersions) {
    const family = entry.version.split('.').slice(0, 2).join('.')
    if ((!legacy.has(entry.version) && !/^(?:2[6-9]|[3-9][0-9]|[1-9][0-9]{2,})\.\d+(\.\d+)?$/.test(entry.version))
      || (entry.paperDownloadUrl !== undefined && !validPaperDownloadUrl(entry.paperDownloadUrl))
      || series.has(family) || !/^[\w][\w.-]{0,127}(-jdk)?$/.test(entry.imageTag)
      || !Number.isSafeInteger(entry.paperBuild) || entry.paperBuild < 1) {
      throw new Error('Invalid Minecraft catalog entry')
    }
    series.add(family)
  }
  const ids = new Set<string>()
  const quantity = /^\d+(?:\.\d+)?(?:m|[KMGTPE]i?)?$/
  for (const plan of catalog.plans) {
    if (typeof plan.id !== 'string' || !plan.id || ids.has(plan.id)
      || ![plan.cpu, plan.memory, plan.storage].every((value) => typeof value === 'string' && quantity.test(value) && parseFloat(value) > 0)) {
      throw new Error('Invalid plan entry')
    }
    ids.add(plan.id)
  }
  for (const engine of ['mysql', 'mariadb', 'redis'] as const) {
    const rule = catalog.databases[engine]
    if (!Array.isArray(rule.allowedRepositories) || !rule.allowedRepositories.length
      || !rule.allowedRepositories.every((v) => typeof v === 'string' && v.length <= 255
        && /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9][a-z0-9._/-]*$/.test(v))
      || !rule.allowedRepositories.some((repo) => rule.defaultImage === repo + ':latest'
        || (rule.defaultImage.startsWith(repo) && /^(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/.test(rule.defaultImage.slice(repo.length))))) {
      throw new Error('Invalid database catalog entry')
    }
  }
  return {
    minecraftVersions: catalog.minecraftVersions.map(({ version, imageTag, paperBuild, paperDownloadUrl }) => ({ version, imageTag, paperBuild, paperDownloadUrl })),
    plans: catalog.plans.map(({ id, cpu, memory, storage }) => ({ id, cpu, memory, storage })),
    databases: Object.fromEntries((['mysql', 'mariadb', 'redis'] as const).map((engine) => {
      const { defaultImage, allowedRepositories } = catalog.databases[engine]
      return [engine, { defaultImage, allowedRepositories }]
    })) as Catalog['databases'],
  }
}
