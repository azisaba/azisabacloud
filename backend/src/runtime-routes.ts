import { constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Database } from './db.ts'
import type { AuthEnvironment } from './auth.ts'
import { ApiError } from './errors.ts'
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

export function runtimeRoutes(db: Database, runtime: ClusterProvisioner, domain: string, maxFileBytes: number) {
  const app = new Hono<AuthEnvironment>()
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
    const container = await authorize(db, c.get('user').id, c.req.param('id'), 'logs')
    active(container)
    const name = container.resource_name + '-0'
    const pod = await kube.get(container.namespace, 'pods', name)
    if (!pod) throw conflict('Container Pod is unavailable')
    kube.verify(pod, container.id)
    const expires = c.get('sessionExpiresAt').getTime() - Date.now()
    if (expires <= 0) throw new ApiError(401, 'unauthenticated', 'Login required')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(expires), c.req.raw.signal])
    const result = await kube.send(kube.path(container.namespace, 'pods', name)
      + '/log?container=main&follow=true&tailLines=200', 'GET', undefined, undefined, signal)
    if (result.status !== 200) {
      result.stream.destroy()
      throw unavailable()
    }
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
        signal.removeEventListener('abort', close)
        controller.abort()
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
    } else if (!existing.data?.[name]) {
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
    const container = await authorize(db, c.get('user').id, id, 'files')
    active(container)
    const preset = c.req.method === 'POST' && c.req.query('action') === 'install-plugin'
    const path = c.req.query('path') ?? ''
    if (preset) requireCapability(container, 'plugins')
    if (preset && (!pluginDirectory || !pluginJarName.test(path))) throw invalid('Invalid plugin preset')
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)])
    let upload: Uint8Array | undefined
    if (preset) {
      const file = await open(join(pluginDirectory!, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ELOOP') throw new ApiError(404, 'not_found', 'Plugin preset not found')
          throw unavailable()
        })
      try {
        const info = await file.stat()
        if (!info.isFile()) throw invalid('Invalid plugin preset')
        if (info.size > maxFileBytes) throw new ApiError(413, 'file_too_large', 'File exceeds the upload limit')
        const buffer = Buffer.alloc(info.size + 1)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset !== info.size) throw conflict('Plugin preset changed during installation')
        upload = buffer.subarray(0, offset)
      } finally {
        await file.close()
      }
    } else if (c.req.method === 'PUT') {
      const reader = c.req.raw.body?.getReader()
      const chunks: Uint8Array[] = []
      let bytes = 0
      try {
        while (reader) {
          const chunk = await reader.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > maxFileBytes) throw new ApiError(413, 'file_too_large', 'File exceeds the upload limit')
          chunks.push(chunk.value)
        }
      } finally {
        await reader?.cancel().catch(() => {})
      }
      upload = Buffer.concat(chunks, bytes)
    }
    return transaction(db, async (conn) => {
      // Check the state after acquiring the file lock so queued requests see deletion.
      await lockFileOperations(conn, id, c.req.method !== 'GET')
      const current = await authorize(conn, c.get('user').id, id, 'files')
      active(current)
      const target = new URL(`http://${host(current, '-files')}:8080/`)
      target.searchParams.set('path', path)
      const params = c.req.method === 'POST' ? ['action', 'destination'] : c.req.method === 'DELETE' ? ['recursive'] : []
      for (const param of params) {
        const value = c.req.query(param)
        if (value !== undefined) target.searchParams.set(param, value)
      }
      const response = await fetch(target, {
        method: c.req.method, signal,
        headers: { Authorization: 'Bearer ' + await secret(current, '-files') },
        body: upload ? Buffer.from(upload) : undefined,
      }).catch((error: unknown) => { throw unavailable('file_service_connection_failed', error) })
      if (response.status === 204) return c.body(null, 204)
      if (![200, 400, 403, 404, 409, 413].includes(response.status)) {
        await response.body?.cancel()
        throw unavailable('file_service_bad_status', Object.assign(new Error(), { status: response.status }))
      }
      const contents = await response.arrayBuffer().catch((error: unknown) => {
        throw unavailable('file_service_response_failed', error)
      })
      const mime = response.headers.get('Content-Type') === 'application/json' ? 'application/json' : 'application/octet-stream'
      return new Response(contents, {
        status: response.status,
        headers: {
          'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          ...(mime === 'application/octet-stream' ? { 'Content-Disposition': 'attachment' } : {}),
        },
      })
    })
  })
  return app
}
