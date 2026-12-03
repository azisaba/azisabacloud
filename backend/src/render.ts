import { createHash } from 'node:crypto'
import type { Resource } from './kubernetes.ts'
import { containerPlan, containerSpec, type Container, type DatabaseSlot } from './container-store.ts'
import { driverFor, type Contribution, type EnvVar } from './templates/index.ts'

export const labelKeys = {
  container: 'azisabacloud.net/container',
  component: 'azisabacloud.net/component',
  template: 'azisabacloud.net/template',
  networkProfile: 'azisabacloud.net/network-profile',
  templateHash: 'azisabacloud.net/template-hash',
} as const

export type SecurityProfile = 'restricted' | 'minecraft'
export type NetworkProfile = 'internet' | 'game'
export interface Profile { security: SecurityProfile; network: NetworkProfile }
export const defaultProfile: Profile = { security: 'restricted', network: 'internet' }

export interface NetworkPeer {
  namespaceSelector: { matchLabels: Record<string, string> }
  podSelector: { matchLabels: Record<string, string> }
}

export interface NetworkRule {
  from: (NetworkPeer | { podSelector: { matchLabels: Record<string, string> } })[]
  ports: { protocol: 'TCP'; port: number }[]
}

export interface ResourceQuantities {
  cpu: string
  memory: string
}

export interface ContainerResources {
  requests: ResourceQuantities
  limits: ResourceQuantities
}

export interface RuntimeConfig {
  forwardingSecret: { name: string; key: string }
  kuvelDiscoveryKey: string
  kuvelDiscoveryValue: string
  kuvelNameKey: string
  kuvelNoSuffixKey: string
  kuvelInitialServer: boolean
  velocityOnlineMode: boolean
  filesImage: string
  dbStorageClass: string
  dbStorage: string
  operationTimeoutMs: number
  terminationGraceSeconds: number
  fileMaxBytes: number
  filesResources: ContainerResources
  sqlResources: ContainerResources
  redisResources: ContainerResources
  panelPeer: NetworkPeer
  velocityPeer: NetworkPeer
  databaseAdminPeers: NetworkPeer[]
}

export type Collection = 'statefulsets' | 'deployments' | 'services' | 'secrets' | 'persistentvolumeclaims' | 'networkpolicies'

export interface Names {
  main: string
  files: string
  data: string
  env: string
  database: (slot: DatabaseSlot['slot']) => string
}

export function names(container: Pick<Container, 'resource_name'>): Names {
  const name = container.resource_name
  return {
    main: name, files: name + '-files', data: name + '-data', env: name + '-env',
    database: (slot) => name + '-' + slot,
  }
}

export interface RenderContext {
  container: Container
  names: Names
  runtime: RuntimeConfig
}

export const selectorLabels = (container: Pick<Container, 'id'>, component: string) =>
  ({ [labelKeys.container]: container.id, [labelKeys.component]: component })

function metadataLabels(container: Container, component: string) {
  return { ...selectorLabels(container, component), 'app.kubernetes.io/managed-by': 'azisabacloud' }
}

function resource(apiVersion: string, kind: string, name: string, container: Container, component: string,
  spec?: Record<string, unknown>): Resource {
  return { apiVersion, kind, metadata: { name, labels: metadataLabels(container, component) }, spec }
}

export const env = (name: string, value: string): EnvVar => ({ name, value })
export const secretEnv = (name: string, secretName: string, key = 'password'): EnvVar => ({
  name, valueFrom: { secretKeyRef: { name: secretName, key } },
})

/** Kubernetes expands $(VAR) in env values, command and args. Escape so values are passed verbatim. */
export const literal = (value: string) => value.replaceAll('$', () => '$$')

function hashed(template: { metadata: { labels: Record<string, string>; annotations?: Record<string, string> }; spec: unknown }) {
  const hash = createHash('sha256').update(JSON.stringify(template)).digest('hex').slice(0, 32)
  return { ...template, metadata: { ...template.metadata, annotations: { ...template.metadata.annotations, [labelKeys.templateHash]: hash } } }
}

export function templateHash(workload: Resource | undefined) {
  const template = workload?.spec?.template as { metadata?: { annotations?: Record<string, string> } } | undefined
  return template?.metadata?.annotations?.[labelKeys.templateHash]
}

export function profileOf(container: Container): Profile {
  return driverFor(container.template)?.profile ?? defaultProfile
}

function podSecurity(profile: Profile, user: number, group: number) {
  return profile.security === 'restricted'
    ? { runAsNonRoot: true, runAsUser: user, runAsGroup: group, seccompProfile: { type: 'RuntimeDefault' } }
    : undefined
}

function containerSecurity(profile: Profile) {
  return profile.security === 'restricted'
    ? { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } }
    : undefined
}

const compact = <T extends Record<string, unknown>>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T

/** Environment variables pointing at the container's own databases. Only ready slots are injected. */
export function databaseEnv(ctx: RenderContext, databases: DatabaseSlot[]): EnvVar[] {
  return databases.filter((slot) => slot.state === 'ready').flatMap((slot) => {
    const host = ctx.names.database(slot.slot)
    return slot.slot === 'sql'
      ? [env('AZCLOUD_SQL_HOST', host), env('AZCLOUD_SQL_PORT', '3306'), env('AZCLOUD_SQL_DATABASE', 'cloud'),
          env('AZCLOUD_SQL_USER', 'cloud'), secretEnv('AZCLOUD_SQL_PASSWORD', host)]
      : [env('AZCLOUD_REDIS_HOST', host), env('AZCLOUD_REDIS_PORT', '6379'), secretEnv('AZCLOUD_REDIS_PASSWORD', host)]
  })
}

/** What a container runs when no managed template controls it. */
function customContribution(container: Container): Contribution {
  const spec = containerSpec(container)
  return { image: container.resolved_image ?? spec.image!, command: spec.command, args: spec.args, env: [] }
}

export interface Manifests {
  profile: Profile
  networkPolicies: Resource[]
  secrets: Resource[]
  services: Resource[]
  claim: Resource
  files: Resource
  main: Resource
}

export function renderContainer(ctx: RenderContext, databases: DatabaseSlot[], password: () => string): Manifests {
  const { container, names: n, runtime } = ctx
  const driver = driverFor(container.template)
  const profile = profileOf(container)
  const spec = containerSpec(container)
  const plan = containerPlan(container)
  const contribution = driver ? driver.render(ctx) : customContribution(container)
  const mountPath = driver?.lockedSpec.includes('mountPath') ? '/data' : spec.mountPath
  const user = driver?.lockedSpec.includes('runAsUser') ? 1000 : spec.runAsUser
  const group = driver?.lockedSpec.includes('runAsGroup') ? 1000 : spec.runAsGroup

  const ownDatabases = (['sql', 'redis'] as const).map((slot) => ({
    to: [{ podSelector: { matchLabels: selectorLabels(container, slot) } }],
    ports: [{ protocol: 'TCP', port: slot === 'sql' ? 3306 : 6379 }],
  }))
  const policy = (component: string, ingress: object[], egress?: object[]) => resource(
    'networking.k8s.io/v1', 'NetworkPolicy', n.main + '-' + component, container, component, {
      podSelector: { matchLabels: selectorLabels(container, component) },
      policyTypes: egress ? ['Ingress', 'Egress'] : ['Ingress'],
      ingress, ...(egress ? { egress } : {}),
    })

  const secret = (name: string, component: string, data: Record<string, string>) =>
    ({ ...resource('v1', 'Secret', name, container, component), data })
  const passwordData = () => ({ password: Buffer.from(password()).toString('base64') })

  const plainEnv = (variables: EnvVar[]) => variables.map((variable) =>
    variable.value === undefined ? variable : { name: variable.name, value: literal(variable.value) })
  const mainEnv = plainEnv([
    ...Object.entries(spec.env).map(([name, value]) => env(name, value)),
    ...databaseEnv(ctx, databases),
    ...contribution.env,
  ])

  const mainTemplate = hashed({
    metadata: {
      labels: {
        ...selectorLabels(container, 'main'),
        [labelKeys.template]: container.template ?? 'custom',
        [labelKeys.networkProfile]: profile.network,
        ...contribution.labels,
      },
      ...(contribution.annotations ? { annotations: contribution.annotations } : {}),
    },
    spec: compact({
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: runtime.terminationGraceSeconds,
      securityContext: podSecurity(profile, user, group),
      volumes: [{ name: 'data', persistentVolumeClaim: { claimName: n.data } }],
      initContainers: contribution.initContainers,
      containers: [compact({
        name: 'main',
        image: contribution.image,
        command: contribution.command?.map(literal),
        args: contribution.args?.map(literal),
        env: mainEnv,
        envFrom: [{ secretRef: { name: n.env } }],
        ports: contribution.ports,
        readinessProbe: contribution.readinessProbe,
        resources: { requests: { cpu: plan.cpu, memory: plan.memory }, limits: { cpu: plan.cpu, memory: plan.memory } },
        securityContext: containerSecurity(profile),
        volumeMounts: [{ name: 'data', mountPath }],
      })],
    }),
  })

  const filesTemplate = hashed({
    metadata: { labels: selectorLabels(container, 'files') },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: podSecurity(profile, user, group) ?? { runAsUser: 1000, runAsGroup: 1000 },
      volumes: [{ name: 'data', persistentVolumeClaim: { claimName: n.data } }],
      containers: [compact({
        name: 'files', image: runtime.filesImage, args: ['files'],
        env: [secretEnv('FILE_TOKEN', n.files), env('FILE_MAX_BYTES', String(runtime.fileMaxBytes))],
        ports: [{ name: 'http', containerPort: 8080 }],
        resources: runtime.filesResources,
        readinessProbe: { tcpSocket: { port: 'http' }, periodSeconds: 2 },
        securityContext: containerSecurity(profile),
        volumeMounts: [{ name: 'data', mountPath: '/data' }],
      })],
    },
  })

  const extra = driver?.resources(ctx, password) ?? []
  return {
    profile,
    networkPolicies: [
      policy('main', driver?.ingress(ctx) ?? [], ownDatabases),
      policy('files', [{ from: [runtime.panelPeer], ports: [{ protocol: 'TCP', port: 8080 }] }]),
    ],
    secrets: [
      secret(n.files, 'files', passwordData()),
      secret(n.env, 'main', {}),
      ...extra.filter((item) => item.collection === 'secrets').map((item) => item.resource),
    ],
    services: [
      resource('v1', 'Service', n.files, container, 'files', {
        selector: selectorLabels(container, 'files'), ports: [{ port: 8080, name: 'http' }],
      }),
      ...extra.filter((item) => item.collection === 'services').map((item) => item.resource),
    ],
    claim: resource('v1', 'PersistentVolumeClaim', n.data, container, 'main', {
      storageClassName: container.storage_class, accessModes: ['ReadWriteMany'], resources: { requests: { storage: plan.storage } },
    }),
    files: resource('apps/v1', 'Deployment', n.files, container, 'files', {
      replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: selectorLabels(container, 'files') },
      template: filesTemplate,
    }),
    main: resource('apps/v1', 'StatefulSet', n.main, container, 'main', {
      serviceName: n.main, replicas: 0, selector: { matchLabels: selectorLabels(container, 'main') },
      template: mainTemplate,
    }),
  }
}

export const sqlReadinessProbe = { tcpSocket: { port: 3306 }, periodSeconds: 5 }

export interface DatabaseManifests {
  networkPolicy: Resource
  secret: Resource
  claim: Resource
  service: Resource
  workload: Resource
}

export function renderDatabase(ctx: RenderContext, slot: DatabaseSlot, image: string, password: () => string): DatabaseManifests {
  const { container, runtime } = ctx
  const name = ctx.names.database(slot.slot)
  const profile = profileOf(container)
  const redis = slot.engine === 'redis'
  const port = redis ? 6379 : 3306
  const component = slot.slot
  // Official database images use UID 999 for their service user.
  const security = podSecurity(profile, 999, 999)
  return {
    networkPolicy: resource('networking.k8s.io/v1', 'NetworkPolicy', container.resource_name + '-' + component, container, component, {
      podSelector: { matchLabels: selectorLabels(container, component) },
      policyTypes: ['Ingress'],
      ingress: [{
        from: [{ podSelector: { matchLabels: selectorLabels(container, 'main') } }, ...runtime.databaseAdminPeers],
        ports: [{ protocol: 'TCP', port }],
      }],
    }),
    secret: { ...resource('v1', 'Secret', name, container, component), data: { password: Buffer.from(password()).toString('base64') } },
    claim: resource('v1', 'PersistentVolumeClaim', name, container, component, {
      storageClassName: slot.storage_class ?? runtime.dbStorageClass, accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: slot.storage_size ?? runtime.dbStorage } },
    }),
    service: resource('v1', 'Service', name, container, component, {
      selector: selectorLabels(container, component), ports: [{ port, name: 'database' }],
    }),
    workload: resource('apps/v1', 'StatefulSet', name, container, component, {
      serviceName: name, replicas: 1, selector: { matchLabels: selectorLabels(container, component) },
      template: {
        metadata: { labels: selectorLabels(container, component) },
        spec: compact({
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: security ? { ...security, fsGroup: 999 } : undefined,
          volumes: [{ name: 'data', persistentVolumeClaim: { claimName: name } }],
          containers: [compact({
            name: 'database', image,
            env: redis ? [secretEnv('DB_PASSWORD', name)] : [
              env('MYSQL_DATABASE', 'cloud'), env('MYSQL_USER', 'cloud'),
              env('MYSQL_RANDOM_ROOT_PASSWORD', 'yes'), secretEnv('MYSQL_PASSWORD', name), secretEnv('MYSQL_PWD', name),
            ],
            ...(redis ? { command: ['sh', '-ec'], args: ['exec docker-entrypoint.sh redis-server --appendonly yes --requirepass "$DB_PASSWORD"'] } : {}),
            ports: [{ name: 'database', containerPort: port }],
            resources: redis ? runtime.redisResources : runtime.sqlResources,
            volumeMounts: [{ name: 'data', mountPath: redis ? '/data' : '/var/lib/mysql' }],
            readinessProbe: redis
              ? { exec: { command: ['sh', '-ec', 'REDISCLI_AUTH="$DB_PASSWORD" redis-cli ping | grep -qx PONG'] }, periodSeconds: 5 }
              : sqlReadinessProbe,
            securityContext: containerSecurity(profile),
          })],
        }),
      },
    }),
  }
}
