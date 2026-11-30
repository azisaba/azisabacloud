import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Database } from './db.ts'
import type { AuthEnvironment } from './auth.ts'
import { ApiError } from './errors.ts'
import { ClusterProvisioner } from './provisioner.ts'
import { sendRconCommand } from './rcon.ts'
import { authorize, checkId, invalid, lockFileOperations, slots, transaction, type Server } from './server-store.ts'

const unavailable = () => new ApiError(502, 'runtime_unavailable', 'Server service is unavailable')
const conflict = (message: string) => new ApiError(409, 'server_state_conflict', message)

function active(server: Server) {
  if (server.desired_state === 'deleting') throw conflict('Server is being deleted')
}

export function runtimeRoutes(db: Database, runtime: ClusterProvisioner, domain: string, maxFileBytes: number) {
  const app = new Hono<AuthEnvironment>()
  const { kube } = runtime
  const host = (server: Server, suffix = '') => `${server.resource_name}${suffix}.${server.namespace}.svc.${domain}`
  async function secret(server: Server, suffix = '') {
    const resource = await kube.get(server.namespace, 'secrets', server.resource_name + suffix)
    if (!resource) throw unavailable()
    const value = kube.verify(resource, server.id).data?.password
    if (!value) throw unavailable()
    return Buffer.from(value, 'base64').toString()
  }

  app.get('/servers/:id/logs', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'logs')
    active(server)
    const name = server.resource_name + '-0'
    const pod = await kube.get(server.namespace, 'pods', name)
    if (!pod) throw conflict('Minecraft Pod is unavailable')
    kube.verify(pod, server.id)
    const expires = c.get('sessionExpiresAt').getTime() - Date.now()
    if (expires <= 0) throw new ApiError(401, 'unauthenticated', 'Login required')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(expires), c.req.raw.signal])
    const result = await kube.send(kube.path(server.namespace, 'pods', name)
      + '/log?container=minecraft&follow=true&tailLines=200', 'GET', undefined, undefined, signal)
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

  app.post('/servers/:id/commands', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'commands')
    active(server)
    if (server.desired_state !== 'running' || await runtime.observe(server) !== 'running') {
      throw conflict('Minecraft is not running')
    }
    const input = await c.req.json().catch(() => { throw invalid('Invalid JSON body') })
    const text = input?.command
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 1400 || /[\r\n\0]/.test(text)) {
      throw invalid('Invalid console command')
    }
    return c.json({ result: await sendRconCommand(host(server), await secret(server), text) })
  })

  app.get('/servers/:id/databases/:slot/connection', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'database_connection')
    active(server)
    const name = c.req.param('slot')
    if (name !== 'sql' && name !== 'redis') throw invalid('Invalid database slot')
    const slot = (await slots(db, server.id)).find((entry) => entry.slot === name)
    if (slot?.state !== 'ready') throw conflict('Database is not ready')
    return c.json({
      engine: slot.engine, host: host(server, '-' + name), port: name === 'sql' ? 3306 : 6379,
      username: name === 'sql' ? 'cloud' : 'default', database: name === 'sql' ? 'cloud' : 0,
      password: await secret(server, '-' + name),
    })
  })

  app.on(['GET', 'PUT', 'DELETE'], '/servers/:id/files', async (c) => {
    const id = checkId(c.req.param('id'))
    active(await authorize(db, c.get('user').id, id, 'files'))
    const path = c.req.query('path') ?? ''
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)])
    let upload: Uint8Array | undefined
    if (c.req.method === 'PUT') {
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
      await lockFileOperations(conn, id)
      const server = await authorize(conn, c.get('user').id, id, 'files')
      active(server)
      const target = new URL(`http://${host(server, '-files')}:8080/`)
      target.searchParams.set('path', path)
      const response = await fetch(target, {
        method: c.req.method, signal,
        headers: { Authorization: 'Bearer ' + await secret(server, '-files') },
        body: upload ? Buffer.from(upload) : undefined,
      }).catch(() => { throw unavailable() })
      if (response.status === 204) return c.body(null, 204)
      if (![200, 400, 403, 404, 409, 413].includes(response.status)) {
        await response.body?.cancel()
        throw unavailable()
      }
      const contents = await response.arrayBuffer()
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
