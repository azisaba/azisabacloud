import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { Kubernetes, sqlReadinessProbe, type Resource } from './kubernetes.ts'
import { validateJvmOpts } from './jvm-options.ts'
import { serverConfiguration, type DatabaseSlot, type Server } from './server-store.ts'
import { OperationFailure, type Provisioner } from './worker.ts'

const exec = promisify(execFile)
const ownerKey = 'azisabacloud.net/server'
const componentKey = 'azisabacloud.net/component'
const password = () => randomBytes(32).toString('hex')

export interface RuntimeConfig {
  forwardingSecret: { name: string; key: string }
  kuvelDiscoveryKey: string
  kuvelDiscoveryValue: string
  kuvelNameKey: string
  filesImage: string
  dbStorageClass: string
  dbStorage: string
  operationTimeoutMs: number
  terminationGraceSeconds: number
  fileMaxBytes: number
  filesResources: ContainerResources
  sqlResources: ContainerResources
  redisResources: ContainerResources
  kuvelNameKind: 'label' | 'annotation'
  kuvelNoSuffixKey: string
  kuvelInitialServer: boolean
  velocityOnlineMode: boolean
  panelPeer: NetworkPeer
  velocityPeer: NetworkPeer
  databaseAdminPeers: NetworkPeer[]
}

export interface ResourceQuantities {
  cpu: string
  memory: string
}

export interface ContainerResources {
  requests: ResourceQuantities
  limits: ResourceQuantities
}

export interface NetworkPeer {
  namespaceSelector: { matchLabels: Record<string, string> }
  podSelector: { matchLabels: Record<string, string> }
}

function labels(server: Server, component: string) {
  return { [ownerKey]: server.id, [componentKey]: component }
}

function resource(apiVersion: string, kind: string, name: string, server: Server, component: string,
  spec?: Record<string, unknown>): Resource {
  return { apiVersion, kind, metadata: { name, labels: labels(server, component) }, spec }
}

function pvc(name: string, server: Server, component: string, storageClassName: string, storage: string, mode: string) {
  return resource('v1', 'PersistentVolumeClaim', name, server, component, {
    storageClassName, accessModes: [mode], resources: { requests: { storage } },
  })
}

function service(name: string, server: Server, component: string, port: number, portName: string, headless = false) {
  return resource('v1', 'Service', name, server, component, {
    ...(headless ? { clusterIP: 'None' } : {}),
    selector: labels(server, component), ports: [{ port, name: portName }],
  })
}

function secret(name: string, server: Server, component: string, value: string) {
  return { ...resource('v1', 'Secret', name, server, component), data: { password: Buffer.from(value).toString('base64') } }
}

const env = (name: string, value: string) => ({ name, value })
const secretEnv = (name: string, secretName: string, key = 'password') => ({
  name, valueFrom: { secretKeyRef: { name: secretName, key } },
})

export class ClusterProvisioner implements Provisioner {
  readonly kube: Kubernetes
  readonly config: RuntimeConfig

  constructor(kube: Kubernetes, config: RuntimeConfig) {
    this.kube = kube
    this.config = config
  }

  async wait(check: () => Promise<boolean>, message: string) {
    const deadline = Date.now() + this.config.operationTimeoutMs
    do {
      if (await check()) return
      await delay(1000)
    } while (Date.now() < deadline)
    throw new OperationFailure(message)
  }

  async policy(server: Server, component: string, ingress: object[], egress?: object[]) {
    await this.kube.ensure(server.namespace, 'networkpolicies', resource(
      'networking.k8s.io/v1', 'NetworkPolicy', server.resource_name + '-' + component, server, component, {
        podSelector: { matchLabels: labels(server, component) },
        policyTypes: egress ? ['Ingress', 'Egress'] : ['Ingress'],
        ingress, ...(egress ? { egress } : {}),
      },
    ), server.id)
  }

  async game(server: Server, running: boolean) {
    const { namespace, id, resource_name: name } = server
    const { minecraft, plan, storageClass, jvmOpts: savedJvmOpts, customServerJar } = serverConfiguration(server)
    // Re-check stored options so values saved before the allowlist existed are not applied.
    const jvmOpts = savedJvmOpts === undefined ? undefined : validateJvmOpts(savedJvmOpts)
    if (jvmOpts === undefined && savedJvmOpts !== undefined) {
      throw new OperationFailure('Saved JVM options are not allowed. Update them in the server settings.')
    }
    const gameSettings = {
      TYPE: customServerJar ? 'CUSTOM' : 'PAPER',
      CUSTOM_SERVER: customServerJar,
      PAPER_BUILD: customServerJar ? undefined : String(minecraft.paperBuild),
      PAPER_DOWNLOAD_URL: customServerJar ? undefined : minecraft.paperDownloadUrl,
      JVM_OPTS: jvmOpts || undefined,
    }
    // Double dollar signs to keep Kubernetes from expanding $(VAR) references.
    const gameEnv = Object.entries(gameSettings).map(([name, value]) =>
      [name, value?.replaceAll('$', () => '$$')] as const)
    const files = name + '-files'
    const data = name + '-data'
    await this.policy(server, 'game', [
      { from: [this.config.velocityPeer], ports: [{ protocol: 'TCP', port: 25565 }] },
      { from: [this.config.panelPeer], ports: [{ protocol: 'TCP', port: 25575 }] },
    ], [
      { to: [{ podSelector: { matchLabels: labels(server, 'sql') } }], ports: [{ protocol: 'TCP', port: 3306 }] },
      { to: [{ podSelector: { matchLabels: labels(server, 'redis') } }], ports: [{ protocol: 'TCP', port: 6379 }] },
    ])
    await this.policy(server, 'files', [
      { from: [this.config.panelPeer], ports: [{ protocol: 'TCP', port: 8080 }] },
    ])
    await this.kube.ensure(namespace, 'secrets', secret(name, server, 'game', password()), id)
    await this.kube.ensure(namespace, 'secrets', secret(files, server, 'files', password()), id)
    await this.kube.ensure(namespace, 'persistentvolumeclaims', pvc(data, server, 'game', storageClass, plan.storage, 'ReadWriteMany'), id)
    await this.kube.ensure(namespace, 'services', service(name, server, 'game', 25575, 'rcon', true), id)
    await this.kube.ensure(namespace, 'services', service(files, server, 'files', 8080, 'http'), id)
    await this.kube.ensure(namespace, 'deployments', resource('apps/v1', 'Deployment', files, server, 'files', {
      replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels(server, 'files') },
      template: {
        metadata: { labels: labels(server, 'files') },
        spec: {
          automountServiceAccountToken: false,
          securityContext: { runAsUser: 1000, runAsGroup: 1000 },
          volumes: [{ name: 'data', persistentVolumeClaim: { claimName: data } }],
          containers: [{
            name: 'files', image: this.config.filesImage, args: ['files'],
            env: [secretEnv('FILE_TOKEN', files), env('FILE_MAX_BYTES', String(this.config.fileMaxBytes))],
            ports: [{ name: 'http', containerPort: 8080 }],
            resources: this.config.filesResources,
            readinessProbe: { tcpSocket: { port: 'http' }, periodSeconds: 2 },
            volumeMounts: [{ name: 'data', mountPath: '/data' }],
          }],
        },
      },
    }), id)
    await this.kube.ensure(namespace, 'statefulsets', resource('apps/v1', 'StatefulSet', name, server, 'game', {
      serviceName: name, replicas: 0, selector: { matchLabels: labels(server, 'game') },
      template: {
        metadata: {
          labels: {
            ...labels(server, 'game'), [this.config.kuvelDiscoveryKey]: this.config.kuvelDiscoveryValue, [this.config.kuvelNoSuffixKey]: 'true',
            'kuvel.azisaba.net/initial-server': String(this.config.kuvelInitialServer),
            ...(this.config.kuvelNameKind === 'label' ? { [this.config.kuvelNameKey]: server.velocity_name } : {}),
          },
          ...(this.config.kuvelNameKind === 'annotation' ? { annotations: { [this.config.kuvelNameKey]: server.velocity_name } } : {}),
        },
        spec: {
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: this.config.terminationGraceSeconds,
          volumes: [{ name: 'data', persistentVolumeClaim: { claimName: data } }],
          initContainers: [{
            name: 'forwarding', image: this.config.filesImage, args: ['forwarding'],
            securityContext: { runAsUser: 1000, runAsGroup: 1000 },
            env: [env('MINECRAFT_VERSION', minecraft.version), env('VELOCITY_ONLINE_MODE', String(this.config.velocityOnlineMode)),
              secretEnv('VELOCITY_SECRET', this.config.forwardingSecret.name, this.config.forwardingSecret.key)],
            volumeMounts: [{ name: 'data', mountPath: '/data' }],
          }],
          containers: [{
            name: 'minecraft', image: 'itzg/minecraft-server:' + minecraft.imageTag,
            env: [env('EULA', 'TRUE'), env('VERSION', minecraft.version), env('ONLINE_MODE', 'FALSE'),
              ...gameEnv.flatMap(([name, value]) => value === undefined ? [] : [env(name, value)]),
              env('ENABLE_RCON', 'TRUE'), env('INIT_MEMORY', '256M'), env('MAX_MEMORY', '75%'),
              env('OVERRIDE_SERVER_PROPERTIES', 'TRUE'), env('SKIP_DOWNLOAD_DEFAULTS', 'TRUE'),
              secretEnv('RCON_PASSWORD', name)],
            ports: [{ name: 'minecraft', containerPort: 25565 }, { name: 'rcon', containerPort: 25575 }],
            readinessProbe: { exec: { command: ['mc-health'] }, periodSeconds: 5 },
            resources: { requests: { cpu: plan.cpu, memory: plan.memory }, limits: { cpu: plan.cpu, memory: plan.memory } },
            volumeMounts: [{ name: 'data', mountPath: '/data' }],
          }],
        },
      },
    }), id)
    await this.wait(async () => {
      const deployment = await this.kube.get(namespace, 'deployments', files)
      return !!deployment && this.kube.verify(deployment, id).status?.readyReplicas === 1
    }, 'File service did not become ready')
    if (running) await this.kube.updateGameEnvironment(namespace, name, id, gameEnv)
    await this.setGameScale(server, running)
  }

  async stop(server: Server) {
    await this.setGameScale(server, false)
  }

  private async setGameScale(server: Server, running: boolean) {
    await this.kube.scale(server.namespace, server.resource_name, server.id, Number(running))
    // Evaluate failures against the in-progress state, not a previous error.
    const current = { ...server, observed_state: running ? 'starting' : 'stopping' }
    await this.wait(async () => {
      const state = await this.observe(current, running)
      // A crash-looping or unpullable server never becomes ready. Fail now instead
      // of holding a worker slot until the operation timeout.
      if (running && state === 'error') throw new OperationFailure('Minecraft failed to start')
      return state === (running ? 'running' : 'stopped')
    }, running ? 'Minecraft did not become ready' : 'Minecraft Pod did not terminate')
  }

  async observe(server: Server, running = server.desired_state === 'running') {
    const { namespace, resource_name: name, id } = server
    const statefulset = await this.kube.get(namespace, 'statefulsets', name)
    if (!statefulset) return 'error'
    this.kube.verify(statefulset, id)
    const pod = await this.kube.get(namespace, 'pods', name + '-0')
    if (pod) this.kube.verify(pod, id)
    if (running) {
      const ready = pod?.status?.conditions?.some((condition) => condition.type === 'Ready' && condition.status === 'True')
      if (ready && !pod?.metadata.deletionTimestamp && statefulset.spec?.replicas === 1) return 'running'
      const containers = [...(pod?.status?.containerStatuses ?? []), ...(pod?.status?.initContainerStatuses ?? [])]
      const failed = containers.some(({ state }) => [
        'CrashLoopBackOff', 'ErrImagePull', 'ImagePullBackOff', 'CreateContainerConfigError', 'CreateContainerError',
      ].includes(state?.waiting?.reason ?? ''))
      return failed || pod?.status?.phase === 'Failed' || server.observed_state === 'error' ? 'error' : 'starting'
    }
    if (!pod && statefulset.spec?.replicas === 0) return 'stopped'
    return server.observed_state === 'error' ? 'error' : 'stopping'
  }

  async database(server: Server, slot: DatabaseSlot, persistImage: (image: string) => Promise<void>) {
    const { namespace, id, resource_name } = server
    const name = resource_name + '-' + slot.slot
    let image = slot.resolved_image
    if (!image) {
      if (slot.requested_image.includes('@')) {
        image = slot.requested_image
      } else {
        const digest = await exec('crane', ['digest', slot.requested_image], { timeout: 30000 })
          .then(({ stdout }) => stdout.trim()).catch(() => '')
        if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new OperationFailure('Database image digest resolution failed')
        image = slot.requested_image.slice(0, slot.requested_image.lastIndexOf(':')) + '@' + digest
      }
      await persistImage(image)
    }
    const redis = slot.engine === 'redis'
    const mountPath = redis ? '/data' : '/var/lib/mysql'
    const port = redis ? 6379 : 3306
    await this.policy(server, slot.slot, [{
      from: [{ podSelector: { matchLabels: labels(server, 'game') } }, ...this.config.databaseAdminPeers],
      ports: [{ protocol: 'TCP', port }],
    }])
    await this.kube.ensure(namespace, 'secrets', secret(name, server, slot.slot, password()), id)
    await this.kube.ensure(namespace, 'persistentvolumeclaims',
      pvc(name, server, slot.slot, slot.storage_class ?? this.config.dbStorageClass, slot.storage_size ?? this.config.dbStorage, 'ReadWriteOnce'), id)
    await this.kube.ensure(namespace, 'services', service(name, server, slot.slot, port, 'database'), id)
    const statefulSet = await this.kube.ensure(namespace, 'statefulsets', resource('apps/v1', 'StatefulSet', name, server, slot.slot, {
      serviceName: name, replicas: 1, selector: { matchLabels: labels(server, slot.slot) },
      template: {
        metadata: { labels: labels(server, slot.slot) },
        spec: {
          automountServiceAccountToken: false,
          volumes: [{ name: 'data', persistentVolumeClaim: { claimName: name } }],
          containers: [{
            name: 'database', image,
            env: redis ? [secretEnv('DB_PASSWORD', name)] : [
              env('MYSQL_DATABASE', 'cloud'), env('MYSQL_USER', 'cloud'),
              env('MYSQL_RANDOM_ROOT_PASSWORD', 'yes'), secretEnv('MYSQL_PASSWORD', name), secretEnv('MYSQL_PWD', name),
            ],
            ...(redis ? { command: ['sh', '-ec'], args: ['exec docker-entrypoint.sh redis-server --appendonly yes --requirepass "$DB_PASSWORD"'] } : {}),
            ports: [{ name: 'database', containerPort: port }],
            resources: redis ? this.config.redisResources : this.config.sqlResources,
            volumeMounts: [{ name: 'data', mountPath }],
            readinessProbe: redis
              ? { exec: { command: ['sh', '-ec', 'REDISCLI_AUTH="$DB_PASSWORD" redis-cli ping | grep -qx PONG'] }, periodSeconds: 5 }
              : sqlReadinessProbe,
          }],
        },
      },
    }), id)
    if (!redis && statefulSet) await this.kube.ensureSqlReadiness(namespace, statefulSet, id)
    await this.wait(async () => {
      const workload = await this.kube.get(namespace, 'statefulsets', name)
      if (!workload) return false
      const { metadata, status } = this.kube.verify(workload, id)
      if (status?.readyReplicas !== 1) return false
      return redis || (
        !!status.updateRevision && status.currentRevision === status.updateRevision
        && (status.observedGeneration ?? 0) >= (metadata.generation ?? 1)
      )
    }, 'Database did not become ready')
  }

  async delete(server: Server, databases: DatabaseSlot[]) {
    const { namespace, id, resource_name: name } = server
    const dbNames = databases.map((slot) => name + '-' + slot.slot)
    const files = name + '-files'
    await this.kube.remove(namespace, 'deployments', files, id)
    for (const workload of [name, ...dbNames]) await this.kube.remove(namespace, 'statefulsets', workload, id)
    await this.wait(async () => {
      if (await this.kube.get(namespace, 'deployments', files)) return false
      for (const workload of [name, ...dbNames]) {
        if (await this.kube.get(namespace, 'statefulsets', workload)) return false
      }
      return true
    }, 'Server workloads did not terminate')
    for (const target of [name, files, ...dbNames]) {
      await this.kube.remove(namespace, 'services', target, id)
      await this.kube.remove(namespace, 'secrets', target, id)
    }
    for (const component of ['game', 'files', ...databases.map((slot) => slot.slot)]) {
      await this.kube.remove(namespace, 'networkpolicies', name + '-' + component, id)
    }
    for (const target of [name + '-data', ...dbNames]) {
      await this.kube.remove(namespace, 'persistentvolumeclaims', target, id)
      await this.wait(async () => !await this.kube.get(namespace, 'persistentvolumeclaims', target),
        'Persistent volume claim did not terminate')
    }
  }
}
