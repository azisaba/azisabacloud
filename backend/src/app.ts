import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { bodyLimit } from 'hono/body-limit'
import { defaultLimits, type ApiLimits } from './config.ts'
import type { Database } from './db.ts'
import { authRoutes, type DiscordConfig } from './auth.ts'
import { ApiError } from './errors.ts'
import { runtimeRoutes } from './runtime-routes.ts'
import type { ClusterProvisioner } from './provisioner.ts'
import type { Catalog } from './catalog.ts'
import { catalogView, containerRoutes } from './container-routes.ts'
import type { Placement } from './container-store.ts'
import { allDrivers } from './templates/index.ts'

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

export function createApp(config: DiscordConfig, db: Database, catalog: Catalog, request = fetch, placement: Placement = {
  namespaces: { restricted: 'containers-azisabacloud', minecraft: 'minecraft-azisabacloud' },
  velocityPrefix: 'azcloud-', storageClass: 'nfs-client',
}, cluster?: { runtime: ClusterProvisioner; domain: string }, limits: ApiLimits = defaultLimits) {
  const app = new Hono<{ Variables: { runtimeRequestId?: string } }>()
  // JSON APIs accept small bodies only. File uploads stream with their own limit.
  const limit = (maxSize: number) => bodyLimit({
    maxSize,
    onError: () => { throw new ApiError(413, 'payload_too_large', 'Request body is too large') },
  })
  const jsonBodyLimit = limit(64 * 1024)
  // A container spec carries env values of up to 512 KiB in total.
  const specBodyLimit = limit(640 * 1024)
  app.use('*', async (c, next) => {
    if (/^\/api\/v1\/containers\/[^/]+\/files$/.test(c.req.path)) return next()
    if (/^\/api\/v1\/containers(?:\/[^/]+\/settings)?$/.test(c.req.path)) return specBodyLimit(c, next)
    return jsonBodyLimit(c, next)
  })
  app.use('/api/v1/containers/:id/*', async (c, next) => {
    const match = /^\/api\/v1\/containers\/([a-f0-9-]{36})\/(console|files|secrets(?:\/[A-Za-z0-9_]+)?)$/i.exec(c.req.path)
    if (!match) return next()
    const requestId = randomUUID()
    const ray = c.req.header('cf-ray') ?? ''
    c.set('runtimeRequestId', requestId)
    c.header('X-Request-ID', requestId)
    const info = {
      requestId, containerId: match[1], endpoint: match[2].split('/')[0], method: c.req.method,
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
  const catalogResponse = catalogView(catalog, allDrivers())
  authenticated.get('/api/v1/catalog', (c) => c.json(catalogResponse))
  authenticated.route('/api/v1', containerRoutes(db, catalog, placement, cluster?.runtime.config, limits))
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
  app.get('/containers', serveFrontend)
  app.get('/containers/*', serveFrontend)
  app.get('/assets/*', serveStatic({ root: './dist' }))
  return app
}
