import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { bodyLimit } from 'hono/body-limit'
import type { ApiLimits } from './config.ts'
import type { Database } from './db.ts'
import { authRoutes, type DiscordConfig } from './auth.ts'
import { ApiError } from './errors.ts'
import { runtimeRoutes } from './runtime-routes.ts'
import type { ClusterProvisioner } from './provisioner.ts'
import { serverRoutes } from './server-routes.ts'
import type { Placement } from './server-store.ts'

function errorDetails(error: unknown): unknown {
  if (!(error instanceof Error)) return undefined
  const details = []
  let cause: unknown = error
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
    const { name, code, status } = cause as Error & { code?: unknown; status?: unknown }
    details.push({
      name: /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error',
      code: typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined,
      status: typeof status === 'number' ? status : undefined,
    })
    cause = cause.cause
  }
  return details
}

export interface Catalog {
  minecraftVersions: { version: string; imageTag: string; paperBuild: number; paperDownloadUrl?: string }[]
  plans: { id: string; cpu: string; memory: string; storage: string }[]
  databases: Record<'mysql' | 'mariadb' | 'redis', {
    defaultImage: string
    allowedRepositories: string[]
  }>
}

const defaultLimits: ApiLimits = {
  serversPerUser: 3, databaseSlotsPerUser: 4, fileOperations: 8, fileOperationsPerUser: 2,
  logStreams: 100, logStreamsPerUser: 3, logStreamSeconds: 1800,
}

export function createApp(config: DiscordConfig, db: Database, catalog: Catalog, request = fetch, placement: Placement = {
  namespace: 'minecraft-azisabacloud', velocityPrefix: 'azcloud-', storageClass: 'nfs-client',
}, cluster?: { runtime: ClusterProvisioner; domain: string }, limits: ApiLimits = defaultLimits) {
  const app = new Hono<{ Variables: { runtimeRequestId?: string } }>()
  // JSON APIs accept small bodies only. File uploads stream with their own limit.
  const jsonBodyLimit = bodyLimit({
    maxSize: 64 * 1024,
    onError: () => { throw new ApiError(413, 'payload_too_large', 'Request body is too large') },
  })
  app.use('*', async (c, next) => {
    if (/^\/api\/v1\/servers\/[^/]+\/files$/.test(c.req.path)) return next()
    return jsonBodyLimit(c, next)
  })
  app.use('/api/v1/servers/:id/*', async (c, next) => {
    const match = /^\/api\/v1\/servers\/([a-f0-9-]{36})\/(commands|files)$/i.exec(c.req.path)
    if (!match) return next()
    const requestId = randomUUID()
    const ray = c.req.header('cf-ray') ?? ''
    c.set('runtimeRequestId', requestId)
    c.header('X-Request-ID', requestId)
    const info = {
      requestId, serverId: match[1], endpoint: match[2], method: c.req.method,
      cfRay: /^[a-f0-9]{16,32}(?:-[a-z]{3})?$/i.test(ray) ? ray : undefined,
    }
    const started = Date.now()
    console.info(JSON.stringify({ event: 'runtime_request_started', ...info }))
    await next()
    console.info(JSON.stringify({
      event: 'runtime_request_finished', ...info, status: c.res.status, durationMs: Date.now() - started,
    }))
  })
  const authenticated = authRoutes(config, db, request, limits.clientIpHeader)
  authenticated.get('/api/v1/catalog', (c) => c.json({
    ...catalog,
    minecraftVersions: catalog.minecraftVersions.map(({ version, imageTag, paperBuild }) => ({ version, imageTag, paperBuild })),
  }))
  authenticated.route('/api/v1', serverRoutes(db, catalog, placement, cluster?.runtime.config, limits))
  if (cluster) authenticated.route('/api/v1', runtimeRoutes(db, cluster.runtime, cluster.domain, cluster.runtime.config.fileMaxBytes, limits))
  app.route('/', authenticated)

  app.onError((error, c) => {
    if (!(error instanceof ApiError) || error.status >= 500) {
      console.error(JSON.stringify({
        event: 'api_request_failed', requestId: c.get('runtimeRequestId'), method: c.req.method,
        status: error instanceof ApiError ? error.status : 500, errors: errorDetails(error),
      }))
    }
    if (error instanceof ApiError) {
      return c.json({ code: error.code, message: error.message }, error.status)
    }
    return c.json({ code: 'internal_error', message: 'Internal server error' }, 500)
  })
  app.notFound((c) => c.json({ code: 'not_found', message: 'Route not found' }, 404))
  const serveFrontend = serveStatic({ path: './dist/index.html' })
  app.get('/', serveFrontend)
  app.get('/servers', serveFrontend)
  app.get('/servers/*', serveFrontend)
  app.get('/assets/*', serveStatic({ root: './dist' }))
  return app
}
