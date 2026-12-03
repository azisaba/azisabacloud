import type { MinecraftVersion } from '../catalog.ts'
import { templateConfig } from '../container-store.ts'
import { ApiError } from '../errors.ts'
import { sendRconCommand } from '../rcon.ts'
import { env, secretEnv, selectorLabels, type RenderContext } from '../render.ts'
import type { TemplateDriver } from './index.ts'

export interface MinecraftConfig {
  /** Catalog entry copied at creation, so catalog updates never change an existing container. */
  minecraft: MinecraftVersion
  /** Entered by the user, unique per owner. */
  serverId: string
  /** `<prefix><Discord username>-<serverId>`, fixed at creation. */
  velocityName: string
  jvmOpts?: string
  customServerJar?: string
}

const invalid = (message: string) => new ApiError(400, 'invalid_input', message)

/** Variables the itzg image reads to configure the server. The template sets them. */
const reserved = new Set([
  'EULA', 'TYPE', 'VERSION', 'CUSTOM_SERVER', 'ENABLE_RCON', 'JVM_OPTS', 'INIT_MEMORY', 'MAX_MEMORY', 'MEMORY',
  'ONLINE_MODE', 'OVERRIDE_SERVER_PROPERTIES', 'SKIP_DOWNLOAD_DEFAULTS', 'UID', 'GID',
])

function object(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('templateConfig must be an object')
  return value as Record<string, unknown>
}

export function readJvmOpts(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
    throw invalid('JVM options must be a single line of up to 4096 characters without control characters')
  }
  return value.trim()
}

export function readCustomServerJar(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) {
    throw invalid('Invalid custom server JAR path')
  }
  const path = value.trim()
  if (!path) return ''
  if (!path.startsWith('/data/') || !path.endsWith('.jar')
    || path.slice('/data/'.length).split('/').some((part) => !part || part === '.' || part === '..')) {
    throw invalid('Custom server JAR must be a .jar file under /data')
  }
  return path
}

function applyOptional(config: MinecraftConfig, input: Record<string, unknown>) {
  const next = { ...config }
  if (input.jvmOpts !== undefined) {
    const value = readJvmOpts(input.jvmOpts)
    if (value) next.jvmOpts = value
    else delete next.jvmOpts
  }
  if (input.customServerJar !== undefined) {
    const value = readCustomServerJar(input.customServerJar)
    if (value) next.customServerJar = value
    else delete next.customServerJar
  }
  return next
}

function config(ctx: RenderContext) {
  const value = templateConfig<MinecraftConfig>(ctx.container)
  if (!value) throw new Error('Minecraft container has no template configuration')
  return value
}

export const minecraft: TemplateDriver<MinecraftConfig> = {
  id: 'minecraft',
  label: 'Minecraft',
  description: 'Paper サーバー。既存の Velocity に modern forwarding で接続し、RCON コンソールを使えます。',
  capabilities: ['console', 'velocity', 'plugins'],
  profile: { security: 'minecraft', network: 'game' },
  lockedSpec: ['image', 'command', 'args', 'mountPath', 'runAsUser', 'runAsGroup'],
  reservedEnv: (name) => reserved.has(name) || /^(?:PAPER|RCON)_/.test(name),

  catalogEntry: (catalog) => catalog.minecraft.versions.length ? {
    minecraft: { versions: catalog.minecraft.versions.map(({ version, imageTag, paperBuild }) => ({ version, imageTag, paperBuild })) },
  } : undefined,

  create(input, { catalog, placement, owner }) {
    const data = object(input)
    for (const key of Object.keys(data)) {
      if (!['version', 'serverId', 'jvmOpts', 'customServerJar'].includes(key)) throw invalid(`Unknown templateConfig field: ${key.slice(0, 64)}`)
    }
    const entry = catalog.minecraft.versions.find((item) => item.version === data.version)
    if (!entry) throw invalid('Unknown Minecraft version')
    const { serverId } = data
    if (typeof serverId !== 'string' || !/^[a-zA-Z0-9_-]{1,16}$/.test(serverId)) {
      throw invalid('Server ID must contain 1 to 16 letters, digits, underscores, or hyphens')
    }
    return applyOptional({
      minecraft: entry, serverId, velocityName: `${placement.velocityPrefix}${owner.username}-${serverId}`,
    }, data)
  },

  async onCreate(db, containerId, config, ownerId) {
    await db.query(`
      INSERT INTO minecraft_containers (container_id, owner_id, server_id, minecraft_version, velocity_name)
      VALUES (?, ?, ?, ?, ?)
    `, [containerId, ownerId, config.serverId, config.minecraft.version, config.velocityName]).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        throw new ApiError(409, 'server_id_conflict', 'Server ID or Velocity registration name is already in use')
      }
      throw error
    })
  },

  patch(current, input) {
    const data = object(input)
    for (const key of Object.keys(data)) {
      if (!['jvmOpts', 'customServerJar'].includes(key)) throw invalid(`templateConfig.${key.slice(0, 64)} cannot be changed`)
    }
    return applyOptional(current, data)
  },

  settings: (config) => ({
    version: config.minecraft.version, serverId: config.serverId, jvmOpts: config.jvmOpts ?? '', customServerJar: config.customServerJar ?? '',
  }),

  image: (config) => 'itzg/minecraft-server:' + config.minecraft.imageTag,

  publicView: (config) => ({ version: config.minecraft.version, serverId: config.serverId, velocityName: config.velocityName }),

  render(ctx) {
    const { minecraft: entry, velocityName, jvmOpts, customServerJar } = config(ctx)
    const { runtime, names } = ctx
    const optional = (name: string, value: string | undefined) => value === undefined ? [] : [env(name, value)]
    return {
      image: minecraft.image(config(ctx)),
      env: [
        env('EULA', 'TRUE'), env('VERSION', entry.version), env('ONLINE_MODE', 'FALSE'),
        env('TYPE', customServerJar ? 'CUSTOM' : 'PAPER'),
        ...optional('CUSTOM_SERVER', customServerJar),
        ...optional('PAPER_BUILD', customServerJar ? undefined : String(entry.paperBuild)),
        ...optional('PAPER_DOWNLOAD_URL', customServerJar ? undefined : entry.paperDownloadUrl),
        ...optional('JVM_OPTS', jvmOpts),
        env('ENABLE_RCON', 'TRUE'), env('INIT_MEMORY', '256M'), env('MAX_MEMORY', '75%'),
        env('OVERRIDE_SERVER_PROPERTIES', 'TRUE'), env('SKIP_DOWNLOAD_DEFAULTS', 'TRUE'),
        secretEnv('RCON_PASSWORD', names.main + '-rcon'),
      ],
      ports: [{ name: 'minecraft', containerPort: 25565 }, { name: 'rcon', containerPort: 25575 }],
      readinessProbe: { exec: { command: ['mc-health'] }, periodSeconds: 5 },
      initContainers: [{
        name: 'forwarding', image: runtime.filesImage, args: ['forwarding'],
        securityContext: { runAsUser: 1000, runAsGroup: 1000 },
        env: [env('MINECRAFT_VERSION', entry.version), env('VELOCITY_ONLINE_MODE', String(runtime.velocityOnlineMode)),
          secretEnv('VELOCITY_SECRET', runtime.forwardingSecret.name, runtime.forwardingSecret.key)],
        volumeMounts: [{ name: 'data', mountPath: '/data' }],
      }],
      labels: {
        [runtime.kuvelDiscoveryKey]: runtime.kuvelDiscoveryValue,
        [runtime.kuvelNoSuffixKey]: 'true',
        'kuvel.azisaba.net/initial-server': String(runtime.kuvelInitialServer),
      },
      // Discord usernames can exceed what a label value allows, so the name is an annotation.
      annotations: { [runtime.kuvelNameKey]: velocityName },
    }
  },

  ingress: (ctx) => [
    { from: [ctx.runtime.velocityPeer], ports: [{ protocol: 'TCP', port: 25565 }] },
    { from: [ctx.runtime.panelPeer], ports: [{ protocol: 'TCP', port: 25575 }] },
  ],

  resources(ctx, password) {
    const { container, names } = ctx
    const labels = { ...selectorLabels(container, 'main'), 'app.kubernetes.io/managed-by': 'azisabacloud' }
    return [
      {
        collection: 'secrets',
        resource: {
          apiVersion: 'v1', kind: 'Secret', metadata: { name: names.main + '-rcon', labels },
          data: { password: Buffer.from(password()).toString('base64') },
        },
      },
      {
        // Headless Service governing the StatefulSet; the panel reaches RCON through it.
        collection: 'services',
        resource: {
          apiVersion: 'v1', kind: 'Service', metadata: { name: names.main, labels },
          spec: { clusterIP: 'None', selector: selectorLabels(container, 'main'), ports: [{ port: 25575, name: 'rcon' }] },
        },
      },
    ]
  },

  async console(target, command) {
    return sendRconCommand(target.host(), await target.secret('-rcon'), command)
  },
}
