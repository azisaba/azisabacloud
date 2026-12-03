import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { Readable } from 'node:stream'
import { OperationFailure } from './worker.ts'
import { labelKeys, templateHash } from './render.ts'

const account = '/var/run/secrets/kubernetes.io/serviceaccount'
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
    if (resource.metadata.labels?.[labelKeys.container] !== owner) {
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

  /**
   * Replaces the Pod template of a workload when its rendered hash changed. StatefulSets must be
   * scaled to zero first, so a running container never restarts because settings were saved.
   */
  async replaceTemplate(namespace: string, collection: 'statefulsets' | 'deployments', desired: Resource, owner: string,
    requireStopped: boolean) {
    const existing = await this.get(namespace, collection, desired.metadata.name)
    if (!existing) throw new OperationFailure('Workload is missing')
    this.verify(existing, owner)
    if (templateHash(existing) === templateHash(desired)) return
    if (requireStopped && existing.spec?.replicas !== 0) {
      throw new OperationFailure('Stop the container before applying the saved settings')
    }
    await this.json(this.path(namespace, collection, desired.metadata.name), 'PATCH', 'replace Pod template', [
      { op: 'test', path: '/metadata/resourceVersion', value: existing.metadata.resourceVersion },
      { op: 'replace', path: '/spec/template', value: desired.spec?.template },
    ], 'application/json-patch+json')
  }

  /** Sets (string) or removes (null) keys of an owned Secret. Values are base64 encoded here. */
  async patchSecret(namespace: string, name: string, owner: string, values: Record<string, string | null>) {
    const existing = await this.get(namespace, 'secrets', name)
    if (!existing) throw new OperationFailure('Secret is missing')
    this.verify(existing, owner)
    const data = Object.fromEntries(Object.entries(values).map(([key, value]) =>
      [key, value === null ? null : Buffer.from(value).toString('base64')]))
    await this.json(this.path(namespace, 'secrets', name), 'PATCH', 'update Secret', {
      metadata: { resourceVersion: existing.metadata.resourceVersion }, data,
    }, 'application/merge-patch+json')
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
