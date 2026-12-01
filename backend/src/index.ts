import { readFileSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { openDatabase } from './db.ts'
import { createApp } from './app.ts'
import { apiLimits, clusterConfig, integer, loadCatalog, required } from './config.ts'
import { Kubernetes } from './kubernetes.ts'
import { ClusterProvisioner } from './provisioner.ts'
import { work } from './worker.ts'

const callback = new URL(required('DISCORD_CALLBACK_URL'))
if (callback.protocol !== 'https:' || callback.pathname !== '/auth/discord/callback'
  || callback.username || callback.password || callback.search || callback.hash) {
  throw new Error('DISCORD_CALLBACK_URL must be the public HTTPS callback URL')
}
const guildId = required('DISCORD_GUILD_ID')
const clientId = required('DISCORD_CLIENT_ID')
const allowedRoles = required('DISCORD_ALLOWED_ROLE_IDS').split(',').map((role) => role.trim())
if (![clientId, guildId, ...allowedRoles].every((id) => /^\d+$/.test(id))) {
  throw new Error('Discord IDs must contain digits only')
}
const sessionSeconds = Number(process.env.SESSION_TTL_SECONDS ?? 43200)
if (!Number.isInteger(sessionSeconds) || sessionSeconds < 1 || sessionSeconds > 43200) {
  throw new Error('SESSION_TTL_SECONDS must be an integer from 1 to 43200')
}
const port = Number(process.env.PORT ?? 3000)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Invalid PORT')
}

const mode = process.env.PROCESS_MODE ?? 'all'
if (!['all', 'api', 'worker'].includes(mode)) throw new Error('Invalid PROCESS_MODE')
const catalog = loadCatalog()
const workerConcurrency = integer('WORKER_CONCURRENCY', 4, 1, 32)
const { runtime: settings, placement, domain } = clusterConfig()
const runtime = new ClusterProvisioner(await Kubernetes.connect(), settings)
const caFile = process.env.DATABASE_CA_FILE
const db = openDatabase(required('DATABASE_URL'), caFile && readFileSync(caFile, 'utf8'))
const app = createApp({
  callback,
  clientId,
  clientSecret: required('DISCORD_CLIENT_SECRET'),
  guildId,
  allowedRoles: new Set(allowedRoles),
  sessionSeconds,
}, db, catalog, fetch, placement, { runtime, domain }, apiLimits())
const server = mode === 'worker' ? undefined : serve({
  fetch: app.fetch, hostname: '0.0.0.0', port,
}, () => console.info(`AzisabaCloud API listening on port ${port}`))
const serverClosed = server && new Promise<void>((resolve) => server.once('close', resolve))
const stop = new AbortController()
function shutdown() {
  stop.abort()
  server?.close()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)

if (mode !== 'api') {
  await work(db, runtime, stop.signal, workerConcurrency)
}
await serverClosed
await db.end()
