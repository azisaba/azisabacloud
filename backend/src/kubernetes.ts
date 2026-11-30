import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { Readable } from 'node:stream'
import { OperationFailure } from './worker.ts'

const account = '/var/run/secrets/kubernetes.io/serviceaccount'
export const sqlReadinessProbe = { tcpSocket: { port: 3306 }, periodSeconds: 5 }
export interface Resource {
  apiVersion: string
  kind: string
  metadata: {
    name: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
    deletionTimestamp?: string
    resourceVersion?: string
    generation?: number
  }
  spec?: Record<string, unknown>
  status?: {
    readyReplicas?: number
    observedGeneration?: number
    currentRevision?: string
    updateRevision?: string
    conditions?: { type: string; status: string }[]
    containerStatuses?: ContainerStatus[]
    initContainerStatuses?: ContainerStatus[]
    phase?: string
  }
  data?: Record<string, string>
}

interface ContainerStatus {
  state?: { waiting?: { reason?: string } }
}

export const resources = {
  statefulsets: 'apps/v1',
  deployments: 'apps/v1',
  services: 'v1',
  secrets: 'v1',
  persistentvolumeclaims: 'v1',
  pods: 'v1',
  networkpolicies: 'networking.k8s.io/v1',
} as const

type Collection = keyof typeof resources

export class KubernetesError extends OperationFailure {
  readonly status: number
  constructor(status: number, action: string) {
    super(`Kubernetes ${action} failed (HTTP ${status})`)
    this.status = status
  }
}

export class Kubernetes {
  readonly host: string
  readonly port: number
  readonly ca: Buffer
  constructor(host: string, port: number, ca: Buffer) {
    this.host = host
    this.port = port
    this.ca = ca
  }

  static async connect() {
    const host = process.env.KUBERNETES_SERVICE_HOST
    if (!host) throw new Error('KUBERNETES_SERVICE_HOST is required')
    return new Kubernetes(host, Number(process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? 443), await readFile(account + '/ca.crt'))
  }

  path(namespace: string, collection: Collection, name?: string) {
    const version = resources[collection]
    const group = version === 'v1' ? '/api/v1' : '/apis/' + version
    return `${group}/namespaces/${encodeURIComponent(namespace)}/${collection}${name ? '/' + encodeURIComponent(name) : ''}`
  }

  async send(path: string, method: string, payload?: unknown, contentType = 'application/json', signal?: AbortSignal) {
    const token = (await readFile(account + '/token', 'utf8')).trim()
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    return new Promise<{ status: number; stream: Readable }>((resolve, reject) => {
      const req = request({
        host: this.host, port: this.port, ca: this.ca, path, method, signal: signal ?? AbortSignal.timeout(15000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': contentType,
          ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }),
        },
      }, (stream) => resolve({ status: stream.statusCode ?? 502, stream }))
      req.on('error', reject)
      req.end(body)
    })
  }

  async json<T>(path: string, method: string, action: string, payload?: unknown, contentType?: string): Promise<T | undefined> {
    const { status, stream } = await this.send(path, method, payload, contentType)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    if (status === 404 && (method === 'GET' || method === 'DELETE')) return undefined
    if (status < 200 || status >= 300) throw new KubernetesError(status, action)
    return JSON.parse(Buffer.concat(chunks).toString()) as T
  }

  get(namespace: string, collection: Collection, name: string) {
    return this.json<Resource>(this.path(namespace, collection, name), 'GET', 'read ' + collection)
  }

  verify(resource: Resource, owner: string) {
    if (resource.metadata.labels?.['azisabacloud.net/server'] !== owner) {
      throw new OperationFailure('Kubernetes resource ownership does not match')
    }
    return resource
  }

  async ensure(namespace: string, collection: Collection, resource: Resource, owner: string) {
    const existing = await this.get(namespace, collection, resource.metadata.name)
    if (existing) return this.verify(existing, owner)
    try {
      return await this.json<Resource>(this.path(namespace, collection), 'POST', 'create ' + collection, resource)
    } catch (error) {
      if (!(error instanceof KubernetesError) || error.status !== 409) throw error
      const concurrent = await this.get(namespace, collection, resource.metadata.name)
      if (!concurrent) throw error
      return this.verify(concurrent, owner)
    }
  }

  async remove(namespace: string, collection: Collection, name: string, owner: string) {
    const existing = await this.get(namespace, collection, name)
    if (!existing) return
    this.verify(existing, owner)
    await this.json(this.path(namespace, collection, name), 'DELETE', 'delete ' + collection, {
      apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Foreground',
      preconditions: { resourceVersion: existing.metadata.resourceVersion },
    })
  }

  async updateGameEnvironment(
    namespace: string, name: string, owner: string, variables: ReadonlyArray<readonly [string, string | undefined]>,
  ) {
    const statefulSet = await this.get(namespace, 'statefulsets', name)
    if (!statefulSet) throw new OperationFailure('StatefulSet is missing')
    this.verify(statefulSet, owner)
    const template = statefulSet.spec?.template as
      { spec?: { containers?: { name: string; env?: { name: string; value?: string; valueFrom?: unknown }[] }[] } } | undefined
    const game = template?.spec?.containers?.find(container => container.name === 'minecraft')
    if (!game) throw new OperationFailure('Minecraft container is missing')
    const envPatch = variables.flatMap<{ name: string; $patch?: 'delete'; value?: string; valueFrom?: null }>(([name, value]) => {
      const current = game.env?.find(variable => variable.name === name)
      if (value === undefined) return current ? [{ name, $patch: 'delete' }] : []
      if (current?.value === value && current.valueFrom === undefined) return []
      return [{ name, value, valueFrom: null }]
    })
    if (!envPatch.length) return
    if (statefulSet.spec?.replicas !== 0) {
      throw new OperationFailure('Stop Minecraft before applying the saved server settings')
    }

    await this.json(this.path(namespace, 'statefulsets', name), 'PATCH', 'update Minecraft environment', {
      metadata: { resourceVersion: statefulSet.metadata.resourceVersion },
      spec: { template: { spec: { containers: [{ name: 'minecraft', env: envPatch }] } } },
    }, 'application/strategic-merge-patch+json')
  }

  async ensureSqlReadiness(namespace: string, statefulSet: Resource, owner: string) {
    this.verify(statefulSet, owner)
    const template = statefulSet.spec?.template as
      { spec?: { containers?: { name: string; readinessProbe?: { tcpSocket?: { port: number | string } } }[] } } | undefined
    const database = template?.spec?.containers?.find(container => container.name === 'database')
    if (!database) throw new OperationFailure('Database container is missing')
    if (database.readinessProbe?.tcpSocket?.port === sqlReadinessProbe.tcpSocket.port) return

    await this.json(this.path(namespace, 'statefulsets', statefulSet.metadata.name), 'PATCH', 'update SQL readiness probe', {
      metadata: { resourceVersion: statefulSet.metadata.resourceVersion },
      spec: { template: { spec: { containers: [{
        name: 'database',
        readinessProbe: { ...sqlReadinessProbe, $patch: 'replace' },
      }] } } },
    }, 'application/strategic-merge-patch+json')
  }

  async scale(namespace: string, name: string, owner: string, replicas: number) {
    const existing = await this.get(namespace, 'statefulsets', name)
    if (!existing) throw new OperationFailure('StatefulSet is missing')
    this.verify(existing, owner)
    if (existing.spec?.replicas === replicas) return
    await this.json(this.path(namespace, 'statefulsets', name) + '/scale', 'PATCH', 'scale StatefulSet',
      { metadata: { resourceVersion: existing.metadata.resourceVersion }, spec: { replicas } }, 'application/merge-patch+json')
  }
}
