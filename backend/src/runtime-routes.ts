import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Database } from './db.ts'
import type { AuthEnvironment } from './auth.ts'
import { ApiError } from './errors.ts'
import type { ApiLimits } from './config.ts'
import { ConcurrencyLimit, KeyedReadWriteLock } from './limits.ts'
import { ClusterProvisioner } from './provisioner.ts'
import { requireCapability, requiredSecrets } from './container-routes.ts'
import { containerSpec, type Container } from './container-store.ts'
import { authorize, checkId, invalid, lockFileOperations, slots, transaction } from './container-store.ts'
import { envBytes, limits, validEnvName } from './container-spec.ts'
import { KubernetesError } from './kubernetes.ts'
import { names } from './render.ts'
import { driverFor } from './templates/index.ts'
import { OperationFailure } from './worker.ts'

const unavailable = (reason?: string, cause?: unknown) =>
  new ApiError(502, 'runtime_unavailable', 'Container service is unavailable', {
    cause: reason ? Object.assign(new Error(reason, { cause }), { code: reason }) : cause,
  })
const conflict = (message: string) => new ApiError(409, 'container_state_conflict', message)

const pluginJarName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.jar$/

function active(container: Container) {
  if (container.desired_state === 'deleting') throw conflict('Container is being deleted')
}

/** Kubernetes failures inside a request are reported as an unavailable runtime, not as a 500. */
function runtimeFailure(error: unknown): never {
  if (error instanceof KubernetesError || error instanceof OperationFailure) throw unavailable('kubernetes_request_failed', error)
  throw error
}

const fileTimeoutMs = 60_000
// Longer than the request timeout so a lease outlives its request even if cleanup fails.
const fileLeaseSeconds = 90
const logRecheckMs = 30_000

const tooLarge = () => new ApiError(413, 'file_too_large', 'File exceeds the upload limit')

/** Fails the stream when more than `limit` bytes pass through it. */
function byteLimit(limit: number) {
  let total = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length
      callback(total > limit ? tooLarge() : null, chunk)
    },
  })
}

// Streams the request body to the file service and its response back, so no
// file is held in API memory. Content-Length is required by the file service.
function forward(url: URL, method: string, token: string, body: Readable | undefined, length: number | undefined, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = httpRequest(url, {
      method, signal, agent: false,
      headers: { Authorization: 'Bearer ' + token, ...(length === undefined ? {} : { 'Content-Length': length }) },
    }, resolve)
    request.on('error', reject)
    if (!body) return request.end()
    body.on('error', (error) => request.destroy(error))
    body.pipe(request)
  })
}

export function runtimeRoutes(
  db: Database, runtime: ClusterProvisioner, domain: string, maxFileBytes: number, apiLimits: ApiLimits,
) {
  const app = new Hono<AuthEnvironment>()
  const fileOperations = new ConcurrencyLimit(apiLimits.fileOperations, apiLimits.fileOperationsPerUser,
    'Too many file operations are in progress. Try again later.')
  const logStreams = new ConcurrencyLimit(apiLimits.logStreams, apiLimits.logStreamsPerUser,
    'Too many log streams are open. Close another console and try again.')
  const fileLocks = new KeyedReadWriteLock()
  const { kube } = runtime
  const pluginDirectory = process.env.PLUGIN_PRESET_DIRECTORY
  if (pluginDirectory && !isAbsolute(pluginDirectory)) throw new Error('PLUGIN_PRESET_DIRECTORY must be absolute')

  const host = (container: Container, suffix = '') => `${container.resource_name}${suffix}.${container.namespace}.svc.${domain}`
  async function secret(container: Container, suffix = '') {
    const resource = await kube.get(container.namespace, 'secrets', container.resource_name + suffix)
    if (!resource) throw unavailable('runtime_secret_missing')
    const value = kube.verify(resource, container.id).data?.password
    if (!value) throw unavailable('runtime_secret_password_missing')
    return Buffer.from(value, 'base64').toString()
  }

  app.get('/containers/:id/logs', async (c) => {
    const user = c.get('user').id
    const session = c.get('sessionTokenHash')
    const container = await authorize(db, user, c.req.param('id'), 'logs')
    active(container)
    const name = container.resource_name + '-0'
    const pod = await kube.get(container.namespace, 'pods', name)
    if (!pod) throw conflict('Container Pod is unavailable')
    kube.verify(pod, container.id)
    const expires = Math.min(c.get('sessionExpiresAt').getTime() - Date.now(), apiLimits.logStreamSeconds * 1000)
    if (expires <= 0) throw new ApiError(401, 'unauthenticated', 'Login required')
    const release = logStreams.acquire(user)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(expires), c.req.raw.signal])
    let result: Awaited<ReturnType<typeof kube.send>>
    try {
      result = await kube.send(kube.path(container.namespace, 'pods', name)
        + '/log?container=main&follow=true&tailLines=200', 'GET', undefined, undefined, signal)
    } catch (error) {
      release()
      throw error
    }
    if (result.status !== 200) {
      result.stream.destroy()
      release()
      throw unavailable()
    }
    // End the stream after logout, session expiry, permission removal or deletion.
    const recheck = setInterval(() => {
      void (async () => {
        const { rowCount } = await db.query(
          'SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > UTC_TIMESTAMP(6)', [session, user],
        )
        if (!rowCount) return controller.abort()
        active(await authorize(db, user, container.id, 'logs'))
      })().catch((error: unknown) => {
        // Keep the stream through transient DB errors; stop on authorization failures.
        if (error instanceof ApiError) controller.abort()
      })
    }, logRecheckMs)
    return streamSSE(c, async (stream) => {
      const close = () => stream.abort()
      signal.addEventListener('abort', close, { once: true })
      stream.onAbort(() => controller.abort())
      if (signal.aborted) close()
      const reader = Readable.toWeb(result.stream).getReader()
      const decoder = new TextDecoder()
      let partial = ''
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          const lines = (partial + decoder.decode(value as Uint8Array, { stream: true })).split('\n')
          partial = lines.pop() ?? ''
          for (const line of lines) {
            if (signal.aborted) break
            await stream.writeSSE({ event: 'log', data: line })
          }
          if (partial.length > 65536) {
            await stream.writeSSE({ event: 'log', data: partial })
            partial = ''
          }
        }
        if (!signal.aborted && partial) await stream.writeSSE({ event: 'log', data: partial + decoder.decode() })
      } catch {
        if (!signal.aborted) await stream.writeSSE({ event: 'error', data: 'Log stream closed' })
      } finally {
        clearInterval(recheck)
        signal.removeEventListener('abort', close)
        controller.abort()
        release()
        await reader.cancel().catch(() => {})
      }
    })
  })

  app.post('/containers/:id/console', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'console')
    active(container)
    requireCapability(container, 'console')
    const driver = driverFor(container.template)!
    if (container.desired_state !== 'running' || await runtime.observe(container) !== 'running') {
      throw conflict('Container is not running')
    }
    const input = await c.req.json().catch(() => { throw invalid('Invalid JSON body') })
    const text = input?.command
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 1400 || /[\r\n\0]/.test(text)) {
      throw invalid('Invalid console command')
    }
    const result = await driver.console!({
      host: (suffix) => host(container, suffix), secret: (suffix) => secret(container, suffix),
    }, text)
    return c.json({ result })
  })

  async function envSecret(container: Container) {
    const resource = await kube.get(container.namespace, 'secrets', names(container).env).catch(runtimeFailure)
    return resource && kube.verify(resource, container.id)
  }

  app.get('/containers/:id/secrets', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'manage')
    active(container)
    const stored = Object.keys((await envSecret(container))?.data ?? {}).sort()
    return c.json({ names: stored, missing: requiredSecrets(container).filter((name) => !stored.includes(name)) })
  })

  app.on(['PUT', 'DELETE'], '/containers/:id/secrets/:name', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'manage')
    active(container)
    const name = c.req.param('name')
    const reserved = driverFor(container.template)?.reservedEnv ?? (() => false)
    if (!validEnvName(name, reserved)) throw invalid('Secret name is not allowed')
    let value: string | null = null
    if (c.req.method === 'PUT') {
      const input = await c.req.json().catch(() => { throw invalid('Invalid JSON body') })
      value = input?.value
      if (typeof value !== 'string' || Buffer.byteLength(value) > limits.envValueBytes || value.includes('\0')) {
        throw invalid(`Secret value must be a string of up to ${limits.envValueBytes} bytes`)
      }
    }
    const existing = await envSecret(container)
    if (!existing) throw conflict('The container has not been provisioned yet')
    if (value !== null) {
      const decoded = Object.fromEntries(Object.entries(existing.data ?? {}).map(([key, data]) =>
        [key, Buffer.from(data, 'base64').toString()]))
      decoded[name] = value
      if (Object.keys(decoded).length > limits.envCount) throw invalid(`Up to ${limits.envCount} secrets are allowed`)
      if (envBytes(decoded) + envBytes(containerSpec(container).env) > limits.envTotalBytes) {
        throw invalid('Environment variables and secrets are too large')
      }
    } else if (!Object.hasOwn(existing.data ?? {}, name)) {
      // Test presence, not truthiness: an empty secret value is stored as an empty string.
      return c.body(null, 204)
    }
    await kube.patchSecret(container.namespace, names(container).env, container.id, { [name]: value }).catch(runtimeFailure)
    return c.body(null, 204)
  })

  app.get('/containers/:id/databases/:slot/connection', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'database_connection')
    active(container)
    const name = c.req.param('slot')
    if (name !== 'sql' && name !== 'redis') throw invalid('Invalid database slot')
    const slot = (await slots(db, container.id)).find((entry) => entry.slot === name)
    if (slot?.state !== 'ready') throw conflict('Database is not ready')
    return c.json({
      engine: slot.engine, host: host(container, '-' + name), port: name === 'sql' ? 3306 : 6379,
      username: name === 'sql' ? 'cloud' : 'default', database: name === 'sql' ? 'cloud' : 0,
      password: await secret(container, '-' + name),
    })
  })

  app.get('/containers/:id/plugin-presets', async (c) => {
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'files')
    active(container)
    requireCapability(container, 'plugins')
    if (!pluginDirectory) return c.json([])
    const entries = await readdir(pluginDirectory, { withFileTypes: true }).catch(() => { throw unavailable() })
    return c.json(entries.filter((entry) => entry.isFile() && pluginJarName.test(entry.name))
      .map((entry) => entry.name).sort())
  })

  app.on(['GET', 'POST', 'PUT', 'DELETE'], '/containers/:id/files', async (c) => {
    const id = checkId(c.req.param('id'))
    const user = c.get('user').id
    const method = c.req.method
    const container = await authorize(db, user, id, 'files')
    active(container)
    const preset = method === 'POST' && c.req.query('action') === 'install-plugin'
    const path = c.req.query('path') ?? ''
    if (preset) requireCapability(container, 'plugins')
    if (preset && (!pluginDirectory || !pluginJarName.test(path))) throw invalid('Invalid plugin preset')
    let length: number | undefined = method === 'GET' ? undefined : 0
    if (method === 'PUT') {
      const declared = c.req.header('Content-Length')
      if (!declared || !/^\d{1,15}$/.test(declared)) throw new ApiError(411, 'length_required', 'Content-Length is required')
      length = Number(declared)
      if (length > maxFileBytes) throw tooLarge()
    }

    const release = fileOperations.acquire(user)
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(fileTimeoutMs)])
    let unlock: (() => void) | undefined
    let file: FileHandle | undefined
    let lease: string | undefined
    let cleaned = false
    const cleanup = async () => {
      if (cleaned) return
      cleaned = true
      release()
      unlock?.()
      await file?.close().catch(() => {})
      if (lease) await db.query('DELETE FROM container_file_leases WHERE id = ?', [lease]).catch(() => {})
    }
    try {
      let body: Readable | undefined
      if (preset) {
        file = await open(join(pluginDirectory!, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ELOOP') throw new ApiError(404, 'not_found', 'Plugin preset not found')
            throw unavailable()
          })
        const info = await file.stat()
        if (!info.isFile()) throw invalid('Invalid plugin preset')
        if (info.size > maxFileBytes) throw tooLarge()
        length = info.size
        if (length) body = file.createReadStream({ start: 0, end: length - 1, autoClose: false })
      } else if (method === 'PUT' && length && c.req.raw.body) {
        body = Readable.fromWeb(c.req.raw.body as import('node:stream/web').ReadableStream).pipe(byteLimit(length))
      }

      // Serialize changes per container in this process, like the former row lock.
      unlock = await fileLocks.acquire(id, method !== 'GET', signal)
      // The DB lock is held only while registering a lease, not during the transfer.
      // Deletion takes the exclusive lock and then waits for active leases to end.
      const current = await transaction(db, async (conn) => {
        await lockFileOperations(conn, id)
        const row = await authorize(conn, user, id, 'files')
        active(row)
        const leaseId = randomUUID()
        await conn.query('INSERT INTO container_file_leases (id, container_id, expires_at) VALUES (?, ?, TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6)))',
          [leaseId, id, fileLeaseSeconds])
        lease = leaseId
        return row
      })
      const target = new URL(`http://${host(current, '-files')}:8080/`)
      target.searchParams.set('path', path)
      const params = method === 'POST' ? ['action', 'destination'] : method === 'DELETE' ? ['recursive'] : []
      for (const param of params) {
        const value = c.req.query(param)
        if (value !== undefined) target.searchParams.set(param, value)
      }
      const token = await secret(current, '-files')
      const response = await forward(target, method, token, body, length, signal).catch((error: unknown) => {
        if (error instanceof ApiError) throw error
        throw unavailable('file_service_connection_failed', error)
      })
      if (response.statusCode === 204) {
        response.destroy()
        await cleanup()
        return c.body(null, 204)
      }
      if (![200, 400, 403, 404, 409, 413].includes(response.statusCode ?? 0)) {
        response.destroy()
        throw unavailable('file_service_bad_status', Object.assign(new Error(), { status: response.statusCode }))
      }
      response.once('close', () => void cleanup())
      const mime = response.headers['content-type'] === 'application/json' ? 'application/json' : 'application/octet-stream'
      const size = response.headers['content-length']
      return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode,
        headers: {
          'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          ...(size && /^\d+$/.test(size) ? { 'Content-Length': size } : {}),
          ...(mime === 'application/octet-stream' ? { 'Content-Disposition': 'attachment' } : {}),
        },
      })
    } catch (error) {
      await cleanup()
      throw error
    }
  })
  return app
}
