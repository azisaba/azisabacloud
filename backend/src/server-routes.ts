import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import type { Connection, Database } from './db.ts'
import type { Catalog } from './app.ts'
import type { AuthEnvironment } from './auth.ts'
import { ApiError } from './errors.ts'
import {
  authorize, checkId, enqueue, ensureIdle, idempotent, invalid, optIn, publicServer,
  publicSlots, serverConfiguration, slots, transaction, type DatabaseStorage, type Engine, type Operation,
  type Placement, type Server, type Slot,
} from './server-store.ts'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Expected a JSON object')
  return value as Record<string, unknown>
}

async function body(c: Context) {
  return object(await c.req.json().catch(() => { throw invalid('Invalid JSON body') }))
}

function readJvmOpts(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
    throw invalid('JVM options must be a single line of up to 4096 characters without control characters')
  }
  return value.trim()
}

function readCustomServerJar(value: unknown): string {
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

function key(c: Context) {
  const value = c.req.header('Idempotency-Key')
  if (!value || !/^[!-~]{1,200}$/.test(value)) throw invalid('A valid Idempotency-Key is required')
  return value
}

function parseSlot(value: string): Slot {
  if (value !== 'sql' && value !== 'redis') throw invalid('Invalid database slot')
  return value
}

function databaseInput(slot: Slot, input: unknown): { engine: Engine; image?: string } {
  const data = object(input)
  const engine = slot === 'redis' && data.engine === undefined ? 'redis' : data.engine
  if (slot === 'sql' ? engine !== 'mysql' && engine !== 'mariadb' : engine !== 'redis') {
    throw invalid('Invalid database engine')
  }
  if (data.image !== undefined && (typeof data.image !== 'string' || data.image.length > 512)) {
    throw invalid('Invalid database image')
  }
  return { engine: engine as Engine, image: data.image }
}

function allowedImage(catalog: Catalog, input: { engine: Engine; image?: string }) {
  const rule = catalog.databases[input.engine]
  const image = input.image ?? rule.defaultImage
  if (typeof image !== 'string' || !rule.allowedRepositories.some((repository) => {
    if (!image.startsWith(repository)) return false
    return /^(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/.test(image.slice(repository.length))
  })) throw invalid('Database image must specify an allowed repository and tag or digest')
  return image
}

export interface Quotas {
  serversPerUser: number
  databaseSlotsPerUser: number
}

const quotaExceeded = (message: string) => new ApiError(409, 'quota_exceeded', message)

// Locks the owner's row so concurrent requests cannot exceed the quota together.
async function checkQuota(conn: Connection, owner: string, quotas: Quotas, servers: number, databaseSlots: number) {
  await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [owner])
  if (servers) {
    const { rows: [count] } = await conn.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM servers WHERE owner_id = ? AND deleted_at IS NULL', [owner],
    )
    if (Number(count.total) + servers > quotas.serversPerUser) {
      throw quotaExceeded(`You can own up to ${quotas.serversPerUser} servers`)
    }
  }
  if (databaseSlots) {
    const { rows: [count] } = await conn.query<{ total: number }>(`
      SELECT COUNT(*) AS total FROM database_slots d JOIN servers s ON s.id = d.server_id
      WHERE s.owner_id = ? AND s.deleted_at IS NULL
    `, [owner])
    if (Number(count.total) + databaseSlots > quotas.databaseSlotsPerUser) {
      throw quotaExceeded(`Your servers can use up to ${quotas.databaseSlotsPerUser} databases in total`)
    }
  }
}

export function serverRoutes(
  db: Database, catalog: Catalog, placement: Placement, databaseStorage?: DatabaseStorage,
  quotas: Quotas = { serversPerUser: 3, databaseSlotsPerUser: 4 },
) {
  const app = new Hono<AuthEnvironment>()

  app.get('/servers', async (c) => {
    const { rows } = await db.query<Server>(`
      SELECT * FROM servers s WHERE deleted_at IS NULL AND (owner_id = ? OR EXISTS (
        SELECT 1 FROM server_permissions p WHERE p.server_id = s.id AND user_id = ? AND permission = 'read'
      )) ORDER BY name, id
    `, [c.get('user').id, c.get('user').id])
    if (!rows.length) return c.json([])
    const databases = await db.query<Awaited<ReturnType<typeof slots>>[number] & { server_id: string }>(
      'SELECT * FROM database_slots WHERE server_id IN (' + rows.map(() => '?').join(', ') + ')',
      rows.map((server) => server.id),
    )
    const byServer = new Map<string, Awaited<ReturnType<typeof slots>>>()
    for (const row of databases.rows) {
      const list = byServer.get(row.server_id) ?? []
      list.push(row)
      byServer.set(row.server_id, list)
    }
    return c.json(rows.map((server) => publicServer(server, byServer.get(server.id) ?? [])))
  })

  app.get('/servers/:id', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'read')
    return c.json(publicServer(server, await slots(db, server.id)))
  })

  app.post('/servers', async (c) => {
    const { id: user, username } = c.get('user')
    const input = await body(c)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw invalid('Invalid server name')
    if (typeof input.minecraftVersion !== 'string' || typeof input.planId !== 'string') {
      throw invalid('Minecraft version and plan are required')
    }
    const { serverId } = input
    if (typeof serverId !== 'string' || !/^[a-zA-Z0-9_-]{1,16}$/.test(serverId)) {
      throw invalid('Server ID must contain 1 to 16 letters, digits, underscores, or hyphens')
    }
    const jvmOpts = input.jvmOpts === undefined ? '' : readJvmOpts(input.jvmOpts)
    const customServerJar = input.customServerJar === undefined ? '' : readCustomServerJar(input.customServerJar)
    const databases = input.databases === undefined ? {} : object(input.databases)
    const selections = Object.keys(databases).sort().map((value) => {
      const slot = parseSlot(value)
      return { slot, ...databaseInput(slot, databases[slot]) }
    })
    const fingerprint: unknown[] = [serverId, name, input.minecraftVersion, input.planId, selections]
    if (jvmOpts) fingerprint.push(jvmOpts)
    if (customServerJar) fingerprint.push({ customServerJar })
    const operationId = await transaction(db, (conn) => idempotent(
      conn, user, 'create', key(c), JSON.stringify(fingerprint), async () => {
        const minecraft = catalog.minecraftVersions.find((entry) => entry.version === input.minecraftVersion)
        const plan = catalog.plans.find((entry) => entry.id === input.planId)
        if (!minecraft || !plan) throw invalid('Unknown Minecraft version or plan')
        await checkQuota(conn, user, quotas, 1, selections.length)
        const id = randomUUID()
        const resource = 'mc-' + id.replaceAll('-', '')
        await conn.query(`
          INSERT INTO servers (
            id, server_id, owner_id, name, minecraft_version, namespace, resource_name, velocity_name,
            configuration, desired_state, observed_state
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', 'provisioning')
        `, [id, serverId, user, name, minecraft.version, placement.namespace, resource,
          `${placement.velocityPrefix}${username}-${serverId}`, JSON.stringify({
            minecraft, plan, storageClass: placement.storageClass,
            ...(jvmOpts ? { jvmOpts } : {}),
            ...(customServerJar ? { customServerJar } : {}),
          })]).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ER_DUP_ENTRY') {
            throw new ApiError(409, 'server_id_conflict', 'Server ID or Velocity registration name is already in use')
          }
          throw error
        })
        await conn.query('INSERT INTO server_file_operations (server_id) VALUES (?)', [id])
        for (const selection of selections) await optIn(conn, id, selection.slot, selection, () => allowedImage(catalog, selection), databaseStorage)
        return enqueue(conn, user, id, 'create')
      },
    ))
    return c.json({ operationId }, 202)
  })

  app.get('/servers/:id/jvm-opts', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'manage')
    return c.json({ jvmOpts: serverConfiguration(server).jvmOpts ?? '' })
  })

  app.patch('/servers/:id/jvm-opts', async (c) => {
    const jvmOpts = readJvmOpts((await body(c)).jvmOpts)
    await transaction(db, async (conn) => {
      const server = await authorize(conn, c.get('user').id, c.req.param('id'), 'manage', true)
      await ensureIdle(conn, server, 'settings')
      const configuration = serverConfiguration(server)
      if (jvmOpts) configuration.jvmOpts = jvmOpts
      else delete configuration.jvmOpts
      await conn.query('UPDATE servers SET configuration = ? WHERE id = ?', [JSON.stringify(configuration), server.id])
    })
    return c.json({ jvmOpts })
  })

  app.get('/servers/:id/custom-server-jar', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'manage')
    return c.json({ customServerJar: serverConfiguration(server).customServerJar ?? '' })
  })

  app.patch('/servers/:id/custom-server-jar', async (c) => {
    const customServerJar = readCustomServerJar((await body(c)).customServerJar)
    await transaction(db, async (conn) => {
      const server = await authorize(conn, c.get('user').id, c.req.param('id'), 'manage', true)
      await ensureIdle(conn, server, 'settings')
      const configuration = serverConfiguration(server)
      if (customServerJar) configuration.customServerJar = customServerJar
      else delete configuration.customServerJar
      await conn.query('UPDATE servers SET configuration = ? WHERE id = ?', [JSON.stringify(configuration), server.id])
    })
    return c.json({ customServerJar })
  })

  for (const kind of ['start', 'stop', 'restart', 'delete'] as const) {
    app.on(kind === 'delete' ? 'DELETE' : 'POST', kind === 'delete' ? '/servers/:id' : '/servers/:id/' + kind, async (c) => {
      const operationId = await transaction(db, async (conn) => {
        const user = c.get('user').id
        const server = await authorize(conn, user, c.req.param('id') ?? '', 'manage', true)
        await ensureIdle(conn, server, kind)
        if (kind === 'restart' && (server.desired_state !== 'running' || server.observed_state !== 'running')) {
          throw new ApiError(409, 'server_state_conflict', 'Minecraft is not running')
        }
        const desired = { start: 'running', stop: 'stopped', restart: 'running', delete: 'deleting' }[kind]
        const observed = { start: 'starting', stop: 'stopping', restart: 'stopping', delete: 'deleting' }[kind]
        await conn.query('UPDATE servers SET desired_state = ?, observed_state = ? WHERE id = ?', [desired, observed, server.id])
        return enqueue(conn, user, server.id, kind)
      })
      return c.json({ operationId }, 202)
    })
  }

  app.get('/operations/:id', async (c) => {
    const { rows: [operation] } = await db.query<Operation>(
      'SELECT * FROM operations WHERE id = ?', [checkId(c.req.param('id'))],
    )
    if (!operation) throw new ApiError(404, 'not_found', 'Operation not found')
    await authorize(db, c.get('user').id, operation.server_id, 'manage', false, true)
    return c.json({
      id: operation.id, serverId: operation.server_id, kind: operation.kind, slot: operation.slot,
      state: operation.state, createdAt: operation.created_at, startedAt: operation.started_at,
      finishedAt: operation.finished_at, failureReason: operation.failure_reason,
    })
  })

  app.get('/servers/:id/databases', async (c) => {
    const server = await authorize(db, c.get('user').id, c.req.param('id'), 'read')
    return c.json(publicSlots(await slots(db, server.id)))
  })

  app.post('/servers/:id/databases/:slot', async (c) => {
    const id = checkId(c.req.param('id'))
    const slot = parseSlot(c.req.param('slot'))
    const user = c.get('user').id
    const data = databaseInput(slot, slot === 'redis' && !c.req.raw.body ? {} : await body(c))
    const operationId = await transaction(db, async (conn) => {
      const server = await authorize(conn, user, id, 'manage', true, true)
      return idempotent(conn, user, `database:${id}:${slot}`, key(c),
        JSON.stringify(data), async () => {
          if (server.deleted_at) throw new ApiError(404, 'not_found', 'Server not found')
          await ensureIdle(conn, server, 'database')
          // Retrying a failed slot reuses its row; only a new slot counts against the owner's quota.
          if (!(await slots(conn, id)).some((entry) => entry.slot === slot)) {
            await checkQuota(conn, server.owner_id, quotas, 0, 1)
          }
          await optIn(conn, id, slot, data, () => allowedImage(catalog, data), databaseStorage)
          return enqueue(conn, user, id, 'database', slot)
        })
    })
    return c.json({ operationId }, 202)
  })

  return app
}
