import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { Catalog } from './catalog.ts'
import { catalogView } from './container-routes.ts'
import type { Container, DatabaseSlot } from './container-store.ts'
import { validateCatalog } from './config.ts'
import { names, renderContainer, renderDatabase, templateHash, type RenderContext, type RuntimeConfig } from './render.ts'
import { allDrivers } from './templates/index.ts'

const peer = (name: string) => ({
  namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } },
  podSelector: { matchLabels: { 'app.kubernetes.io/name': name } },
})

const runtime: RuntimeConfig = {
  forwardingSecret: { name: 'velocity-forwarding', key: 'secret' },
  kuvelDiscoveryKey: 'kuvel.azisaba.net/enable-server-discovery',
  kuvelDiscoveryValue: 'true',
  kuvelNameKey: 'kuvel.azisaba.net/preferred-server-name',
  kuvelNoSuffixKey: 'kuvel.azisaba.net/disable-name-suffix',
  kuvelInitialServer: false,
  velocityOnlineMode: true,
  filesImage: 'runtime:test',
  dbStorageClass: 'local',
  dbStorage: '5Gi',
  operationTimeoutMs: 1000,
  terminationGraceSeconds: 120,
  fileMaxBytes: 1024,
  filesResources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
  sqlResources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { cpu: '1', memory: '1Gi' } },
  redisResources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
  panelPeer: peer('panel'),
  velocityPeer: peer('velocity'),
  databaseAdminPeers: [],
}

const plan = { id: 'small', cpu: '2', memory: '2Gi', storage: '10Gi' }
const id = '11111111-2222-3333-4444-555555555555'

function container(overrides: Partial<Container>): Container {
  return {
    id, owner_id: '1', name: 'test', template: null, namespace: 'containers-azisabacloud',
    resource_name: 'ct-11111111222233334444555555555555', storage_class: 'nfs-client', plan: JSON.stringify(plan),
    spec: JSON.stringify({ image: 'node:22', env: {}, mountPath: '/data', runAsUser: 1000, runAsGroup: 1000 }),
    template_config: null, resolved_image: null, desired_state: 'stopped', observed_state: 'stopped', deleted_at: null,
    ...overrides,
  }
}

const context = (value: Container): RenderContext => ({ container: value, names: names(value), runtime })
const password = () => 'secret'

type Pod = {
  metadata: { labels: Record<string, string>; annotations: Record<string, string> }
  spec: {
    securityContext?: Record<string, unknown>
    initContainers?: { name: string }[]
    containers: {
      name: string; image: string; command?: string[]; args?: string[]
      env: { name: string; value?: string; valueFrom?: unknown }[]
      envFrom: unknown[]; securityContext?: unknown; volumeMounts: { mountPath: string }[]
    }[]
  }
}
const pod = (workload: { spec?: Record<string, unknown> }) => workload.spec!.template as Pod

describe('custom containers', () => {
  const custom = container({
    resolved_image: 'node@sha256:' + 'a'.repeat(64),
    spec: JSON.stringify({
      image: 'node:22', command: ['sh', '-c', 'echo $HOME $(id)'], env: { GREETING: 'hi $(USER)' },
      mountPath: '/home/app', runAsUser: 1001, runAsGroup: 1002,
    }),
  })
  const manifests = renderContainer(context(custom), [], password)
  const template = pod(manifests.main)
  const main = template.spec.containers[0]

  it('runs the pinned image under the restricted profile', () => {
    assert.equal(main.name, 'main')
    assert.equal(main.image, 'node@sha256:' + 'a'.repeat(64))
    assert.deepEqual(template.spec.securityContext, {
      runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1002, seccompProfile: { type: 'RuntimeDefault' },
    })
    assert.deepEqual(main.securityContext, { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    assert.equal(main.volumeMounts[0].mountPath, '/home/app')
    assert.equal(template.metadata.labels['azisabacloud.net/network-profile'], 'internet')
    assert.equal(template.metadata.labels['azisabacloud.net/template'], 'custom')
  })

  it('passes command, args and env values verbatim', () => {
    assert.deepEqual(main.command, ['sh', '-c', 'echo $$HOME $$(id)'])
    assert.deepEqual(main.env, [{ name: 'GREETING', value: 'hi $$(USER)' }])
    assert.deepEqual(main.envFrom, [{ secretRef: { name: custom.resource_name + '-env' } }])
  })

  it('runs the file service as the container user', () => {
    const files = pod(manifests.files)
    assert.equal(files.spec.securityContext?.runAsUser, 1001)
    assert.equal(files.spec.securityContext?.runAsGroup, 1002)
  })

  it('injects connection details for ready databases only', () => {
    const slot = (name: 'sql' | 'redis', state: DatabaseSlot['state']): DatabaseSlot => ({
      slot: name, engine: name === 'sql' ? 'mariadb' : 'redis', requested_image: 'x:1', resolved_image: null,
      storage_class: null, storage_size: null, state,
    })
    const env = pod(renderContainer(context(custom), [slot('sql', 'ready'), slot('redis', 'provisioning')], password).main)
      .spec.containers[0].env.map((item) => item.name)
    assert.ok(env.includes('AZCLOUD_SQL_HOST'))
    assert.ok(env.includes('AZCLOUD_SQL_PASSWORD'))
    assert.ok(!env.includes('AZCLOUD_REDIS_HOST'))
  })

  it('changes the template hash only when the Pod changes', () => {
    const again = renderContainer(context(custom), [], password)
    assert.equal(templateHash(again.main), templateHash(manifests.main))
    const changed = renderContainer(context({ ...custom, resolved_image: 'node@sha256:' + 'b'.repeat(64) }), [], password)
    assert.notEqual(templateHash(changed.main), templateHash(manifests.main))
  })

  it('labels every resource with the container ID', () => {
    for (const item of [manifests.main, manifests.files, manifests.claim, ...manifests.secrets, ...manifests.services,
      ...manifests.networkPolicies]) {
      assert.equal(item.metadata.labels?.['azisabacloud.net/container'], id)
    }
  })

  it('accepts no ingress to the main container', () => {
    const policy = manifests.networkPolicies.find((item) => item.metadata.name.endsWith('-main'))!
    assert.deepEqual(policy.spec?.ingress, [])
  })

  it('runs databases as non-root under the restricted profile', () => {
    const slot: DatabaseSlot = {
      slot: 'redis', engine: 'redis', requested_image: 'redis:7', resolved_image: null,
      storage_class: null, storage_size: null, state: 'provisioning',
    }
    const db = pod(renderDatabase(context(custom), slot, 'redis@sha256:' + 'c'.repeat(64), password).workload)
    assert.deepEqual(db.spec.securityContext, {
      runAsNonRoot: true, runAsUser: 999, runAsGroup: 999, seccompProfile: { type: 'RuntimeDefault' }, fsGroup: 999,
    })
  })
})

describe('minecraft template', () => {
  const minecraft = container({
    template: 'minecraft', namespace: 'minecraft-azisabacloud',
    spec: JSON.stringify({ env: { PLUGIN_TOKEN: 'abc' } }),
    template_config: JSON.stringify({
      minecraft: { version: '1.21.11', imageTag: 'java21-jdk', paperBuild: 132 },
      serverId: 'lobby', velocityName: 'azcloud-alice-lobby', jvmOpts: '-Xss1M',
    }),
  })
  const manifests = renderContainer(context(minecraft), [], password)
  const template = pod(manifests.main)
  const main = template.spec.containers[0]

  it('runs the itzg image with the same settings as before', () => {
    assert.equal(main.image, 'itzg/minecraft-server:java21-jdk')
    assert.deepEqual(main.env, [
      { name: 'PLUGIN_TOKEN', value: 'abc' },
      { name: 'EULA', value: 'TRUE' }, { name: 'VERSION', value: '1.21.11' }, { name: 'ONLINE_MODE', value: 'FALSE' },
      { name: 'TYPE', value: 'PAPER' }, { name: 'PAPER_BUILD', value: '132' }, { name: 'JVM_OPTS', value: '-Xss1M' },
      { name: 'ENABLE_RCON', value: 'TRUE' }, { name: 'INIT_MEMORY', value: '256M' }, { name: 'MAX_MEMORY', value: '75%' },
      { name: 'OVERRIDE_SERVER_PROPERTIES', value: 'TRUE' }, { name: 'SKIP_DOWNLOAD_DEFAULTS', value: 'TRUE' },
      { name: 'RCON_PASSWORD', valueFrom: { secretKeyRef: { name: minecraft.resource_name + '-rcon', key: 'password' } } },
    ])
    assert.equal(template.spec.securityContext, undefined)
    assert.equal(main.securityContext, undefined)
    assert.equal(main.volumeMounts[0].mountPath, '/data')
    assert.deepEqual(template.spec.initContainers?.map((item) => item.name), ['forwarding'])
  })

  it('registers with Kuvel under the stored Velocity name', () => {
    assert.equal(template.metadata.annotations['kuvel.azisaba.net/preferred-server-name'], 'azcloud-alice-lobby')
    assert.equal(template.metadata.labels['kuvel.azisaba.net/preferred-server-name'], undefined)
    assert.equal(template.metadata.labels['kuvel.azisaba.net/enable-server-discovery'], 'true')
    assert.equal(template.metadata.labels['azisabacloud.net/network-profile'], 'game')
  })

  it('accepts Velocity and RCON traffic only', () => {
    const policy = manifests.networkPolicies.find((item) => item.metadata.name.endsWith('-main'))!
    assert.deepEqual(policy.spec?.ingress, [
      { from: [runtime.velocityPeer], ports: [{ protocol: 'TCP', port: 25565 }] },
      { from: [runtime.panelPeer], ports: [{ protocol: 'TCP', port: 25575 }] },
    ])
  })

  it('creates the RCON Secret and headless Service', () => {
    assert.ok(manifests.secrets.some((item) => item.metadata.name === minecraft.resource_name + '-rcon'))
    assert.ok(manifests.services.some((item) => item.metadata.name === minecraft.resource_name && item.spec?.clusterIP === 'None'))
  })
})

describe('catalog', () => {
  const catalog = validateCatalog(JSON.parse(readFileSync(new URL('../catalog.json', import.meta.url), 'utf8')) as Catalog)

  it('lists Minecraft as a managed template and presets as data', () => {
    const view = catalogView(catalog, allDrivers())
    const minecraft = view.templates.find((item) => item.id === 'minecraft')
    assert.equal(minecraft?.kind, 'managed')
    assert.ok(minecraft && 'capabilities' in minecraft && minecraft.capabilities.includes('console'))
    assert.ok(view.templates.some((item) => item.kind === 'preset' && item.id === 'github-runner'))
  })

  it('rejects presets whose image is not allowed', () => {
    assert.throws(() => validateCatalog({
      ...catalog, presets: [{ id: 'bad', label: 'Bad', description: '', spec: { image: 'evil:latest' }, secretEnvNames: [] }],
    }), /Invalid spec in preset bad/)
  })
})
