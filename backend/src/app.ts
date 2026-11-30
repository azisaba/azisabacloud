import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Database } from './db.ts'
import { authRoutes, type DiscordConfig } from './auth.ts'
import { ApiError } from './errors.ts'
import { runtimeRoutes } from './runtime-routes.ts'
import type { ClusterProvisioner } from './provisioner.ts'
import { serverRoutes } from './server-routes.ts'
import type { Placement } from './server-store.ts'

export interface Catalog {
  minecraftVersions: { version: string; imageTag: string; paperBuild: number; paperDownloadUrl?: string }[]
  plans: { id: string; cpu: string; memory: string; storage: string }[]
  databases: Record<'mysql' | 'mariadb' | 'redis', {
    defaultImage: string
    allowedRepositories: string[]
  }>
}

export function createApp(config: DiscordConfig, db: Database, catalog: Catalog, request = fetch, placement: Placement = {
  namespace: 'minecraft-azisabacloud', velocityPrefix: 'azcloud-', storageClass: 'nfs-client',
}, cluster?: { runtime: ClusterProvisioner; domain: string }) {
  const app = new Hono()
  const authenticated = authRoutes(config, db, request)
  authenticated.get('/api/v1/catalog', (c) => c.json({
    ...catalog,
    minecraftVersions: catalog.minecraftVersions.map(({ version, imageTag, paperBuild }) => ({ version, imageTag, paperBuild })),
  }))
  authenticated.route('/api/v1', serverRoutes(db, catalog, placement, cluster?.runtime.config))
  if (cluster) authenticated.route('/api/v1', runtimeRoutes(db, cluster.runtime, cluster.domain, cluster.runtime.config.fileMaxBytes))
  app.route('/', authenticated)

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ code: error.code, message: error.message }, error.status)
    }
    console.error('Request failed', error.name)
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
