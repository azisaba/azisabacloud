import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { Kubernetes, type Resource } from './kubernetes.ts'
import { containerSpec, type Container, type DatabaseSlot } from './container-store.ts'
import {
  names, renderContainer, renderDatabase, type Collection, type RenderContext, type RuntimeConfig,
} from './render.ts'
import { driverFor } from './templates/index.ts'
import { OperationFailure, type Provisioner } from './worker.ts'

export type { NetworkPeer, RuntimeConfig } from './render.ts'

const exec = promisify(execFile)
const password = () => randomBytes(32).toString('hex')

/** Pins `repository:tag` to `repository@sha256:…` so restarts never change the image. */
export async function resolveDigest(image: string) {
  if (image.includes('@')) return image
  const digest = await exec('crane', ['digest', image], { timeout: 30000 })
    .then(({ stdout }) => stdout.trim()).catch(() => '')
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new OperationFailure('Image digest resolution failed')
  return image.slice(0, image.lastIndexOf(':')) + '@' + digest
}

export class ClusterProvisioner implements Provisioner {
  readonly kube: Kubernetes
  readonly config: RuntimeConfig

  constructor(kube: Kubernetes, config: RuntimeConfig) {
    this.kube = kube
    this.config = config
  }

  context(container: Container): RenderContext {
    return { container, names: names(container), runtime: this.config }
  }

  async wait(check: () => Promise<boolean>, message: string) {
    const deadline = Date.now() + this.config.operationTimeoutMs
    do {
      if (await check()) return
      await delay(1000)
    } while (Date.now() < deadline)
    throw new OperationFailure(message)
  }

  private async ensure(container: Container, collection: Collection, resources: Resource[]) {
    for (const item of resources) await this.kube.ensure(container.namespace, collection, item, container.id)
  }

  async container(container: Container, running: boolean, databases: DatabaseSlot[], persistImage: (image: string) => Promise<void>) {
    const { namespace, id } = container
    if (!driverFor(container.template)?.lockedSpec.includes('image') && !container.resolved_image) {
      const image = await resolveDigest(containerSpec(container).image!)
      await persistImage(image)
      container = { ...container, resolved_image: image }
    }
    const manifests = renderContainer(this.context(container), databases, password)
    await this.ensure(container, 'networkpolicies', manifests.networkPolicies)
    await this.ensure(container, 'secrets', manifests.secrets)
    await this.ensure(container, 'persistentvolumeclaims', [manifests.claim])
    await this.ensure(container, 'services', manifests.services)
    await this.ensure(container, 'deployments', [manifests.files])
    await this.ensure(container, 'statefulsets', [manifests.main])
    await this.kube.replaceTemplate(namespace, 'deployments', manifests.files, id, false)
    await this.wait(async () => {
      const deployment = await this.kube.get(namespace, 'deployments', manifests.files.metadata.name)
      if (!deployment) return false
      const { status, metadata } = this.kube.verify(deployment, id)
      return status?.readyReplicas === 1 && (status.observedGeneration ?? 0) >= (metadata.generation ?? 1)
    }, 'File service did not become ready')
    if (running) await this.kube.replaceTemplate(namespace, 'statefulsets', manifests.main, id, true)
    await this.setScale(container, running)
  }

  async stop(container: Container) {
    await this.setScale(container, false)
  }

  private async setScale(container: Container, running: boolean) {
    await this.kube.scale(container.namespace, container.resource_name, container.id, Number(running))
    // Evaluate failures against the in-progress state, not a previous error.
    const current = { ...container, observed_state: running ? 'starting' : 'stopping' }
    await this.wait(async () => {
      const state = await this.observe(current, running)
      // A crash-looping or unpullable container never becomes ready. Fail now instead
      // of holding a worker slot until the operation timeout.
      if (running && state === 'error') throw new OperationFailure('Container failed to start')
      return state === (running ? 'running' : 'stopped')
    }, running ? 'Container did not become ready' : 'Container Pod did not terminate')
  }

  async observe(container: Container, running = container.desired_state === 'running') {
    const { namespace, resource_name: name, id } = container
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
      return failed || pod?.status?.phase === 'Failed' || container.observed_state === 'error' ? 'error' : 'starting'
    }
    if (!pod && statefulset.spec?.replicas === 0) return 'stopped'
    return container.observed_state === 'error' ? 'error' : 'stopping'
  }

  async database(container: Container, slot: DatabaseSlot, persistImage: (image: string) => Promise<void>) {
    const { namespace, id } = container
    let image = slot.resolved_image
    if (!image) {
      image = await resolveDigest(slot.requested_image)
      await persistImage(image)
    }
    const manifests = renderDatabase(this.context(container), slot, image, password)
    await this.kube.ensure(namespace, 'networkpolicies', manifests.networkPolicy, id)
    await this.kube.ensure(namespace, 'secrets', manifests.secret, id)
    await this.kube.ensure(namespace, 'persistentvolumeclaims', manifests.claim, id)
    await this.kube.ensure(namespace, 'services', manifests.service, id)
    await this.kube.ensure(namespace, 'statefulsets', manifests.workload, id)
    const name = manifests.workload.metadata.name
    await this.wait(async () => {
      const workload = await this.kube.get(namespace, 'statefulsets', name)
      if (!workload) return false
      const { metadata, status } = this.kube.verify(workload, id)
      return status?.readyReplicas === 1 && !!status.updateRevision && status.currentRevision === status.updateRevision
        && (status.observedGeneration ?? 0) >= (metadata.generation ?? 1)
    }, 'Database did not become ready')
  }

  async delete(container: Container, databases: DatabaseSlot[]) {
    const { namespace, id } = container
    const ctx = this.context(container)
    const main = renderContainer(ctx, databases, password)
    const dbs = databases.map((slot) => renderDatabase(ctx, slot, slot.resolved_image ?? slot.requested_image, password))
    const workloads: [Collection, string][] = [
      ['deployments', main.files.metadata.name], ['statefulsets', main.main.metadata.name],
      ...dbs.map((db): [Collection, string] => ['statefulsets', db.workload.metadata.name]),
    ]
    for (const [collection, name] of workloads) await this.kube.remove(namespace, collection, name, id)
    await this.wait(async () => {
      for (const [collection, name] of workloads) {
        if (await this.kube.get(namespace, collection, name)) return false
      }
      return true
    }, 'Container workloads did not terminate')
    const rest: [Collection, Resource[]][] = [
      ['services', [...main.services, ...dbs.map((db) => db.service)]],
      ['secrets', [...main.secrets, ...dbs.map((db) => db.secret)]],
      ['networkpolicies', [...main.networkPolicies, ...dbs.map((db) => db.networkPolicy)]],
    ]
    for (const [collection, items] of rest) {
      for (const item of items) await this.kube.remove(namespace, collection, item.metadata.name, id)
    }
    for (const claim of [main.claim, ...dbs.map((db) => db.claim)]) {
      await this.kube.remove(namespace, 'persistentvolumeclaims', claim.metadata.name, id)
      await this.wait(async () => !await this.kube.get(namespace, 'persistentvolumeclaims', claim.metadata.name),
        'Persistent volume claim did not terminate')
    }
  }
}
