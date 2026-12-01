import { createHash, randomUUID } from 'node:crypto'
import type { Connection, Database, Query } from './db.ts'
import type { Catalog } from './app.ts'
import { ApiError } from './errors.ts'

export type Engine = keyof Catalog['databases']
export type Slot = 'sql' | 'redis'
export type Kind = 'create' | 'start' | 'stop' | 'delete' | 'database' | 'restart'
export type Permission = 'read' | 'manage' | 'logs' | 'files' | 'commands' | 'database_connection'

export interface Server {
  id: string
  owner_id: string
  name: string
  minecraft_version: string
  namespace: string
  resource_name: string
  server_id: string | null
  velocity_name: string
  desired_state: 'stopped' | 'running' | 'deleting'
  observed_state: string
  deleted_at: Date | null
  configuration: string | ServerConfiguration
}

export interface ServerConfiguration {
  minecraft: Catalog['minecraftVersions'][number]
  plan: Catalog['plans'][number]
  storageClass: string
  jvmOpts?: string
  customServerJar?: string
}

export function serverConfiguration(server: Server): ServerConfiguration {
  return typeof server.configuration === 'string' ? JSON.parse(server.configuration) as ServerConfiguration : server.configuration
}

export interface Placement {
  namespace: string
  velocityPrefix: string
  storageClass: string
}

export interface DatabaseStorage {
  dbStorageClass: string
  dbStorage: string
}

export interface DatabaseSlot {
  slot: Slot
  engine: Engine
  requested_image: string
  resolved_image: string | null
  storage_class: string | null
  storage_size: string | null
  state: 'provisioning' | 'ready' | 'error'
}

export interface Operation {
  id: string
  server_id: string
  kind: Kind
  slot: Slot | null
  state: string
  created_at: Date
  started_at: Date | null
  finished_at: Date | null
  failure_reason: string | null
}

export const invalid = (message: string) => new ApiError(400, 'invalid_input', message)
const conflict = (message: string) => new ApiError(409, 'operation_conflict', message)

export function checkId(id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw invalid('Invalid ID')
  return id.toLowerCase()
}

export async function transaction<T>(pool: Database, work: (db: Connection) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  let broken = false
  try {
    await db.begin()
    const result = await work(db)
    await db.commit()
    return result
  } catch (error) {
    try {
      await db.rollback()
    } catch {
      broken = true
    }
    throw error
  } finally {
    db.release(broken)
  }
}

export async function lockFileOperations(db: Connection, id: string, exclusive = false) {
  const locking = exclusive ? ' FOR UPDATE' : ' LOCK IN SHARE MODE'
  const { rowCount } = await db.query('SELECT server_id FROM server_file_operations WHERE server_id = ?' + locking, [id])
  if (!rowCount) throw new Error('Missing server file operation lock')
}

export async function authorize(db: Query, user: string, id: string, permission: Permission, lock = false, includeDeleted = false) {
  const { rows: [server] } = await db.query<Server>(
    'SELECT * FROM servers WHERE id = ?' + (lock ? ' FOR UPDATE' : ''), [checkId(id)],
  )
  if (!server || (server.deleted_at && !includeDeleted)) {
    throw new ApiError(404, 'not_found', 'Server not found')
  }
  if (server.owner_id !== user) {
    const grant = await db.query(
      'SELECT 1 FROM server_permissions WHERE server_id = ? AND user_id = ? AND permission = ?',
      [server.id, user, permission],
    )
    if (!grant.rowCount) throw new ApiError(403, 'forbidden', 'Server permission required')
  }
  return server
}

export async function slots(db: Query, id: string) {
  const { rows } = await db.query<DatabaseSlot>('SELECT * FROM database_slots WHERE server_id = ?', [id])
  return rows
}

export function publicSlots(rows: DatabaseSlot[]) {
  return Object.fromEntries((['sql', 'redis'] as const).map((slot) => {
    const row = rows.find((item) => item.slot === slot)
    return [slot, row ? { state: row.state, engine: row.engine, image: row.requested_image, resolvedImage: row.resolved_image } : { state: 'disabled' }]
  }))
}

export function publicServer(server: Server, databases: DatabaseSlot[]) {
  return {
    id: server.id, name: server.name, minecraftVersion: server.minecraft_version,
    desiredState: server.desired_state, observedState: server.observed_state,
    serverId: server.server_id, velocityName: server.velocity_name, databases: publicSlots(databases),
  }
}

export async function enqueue(db: Connection, user: string, server: string, kind: Kind, slot?: Slot) {
  const id = randomUUID()
  await db.query(
    'INSERT INTO operations (id, server_id, user_id, kind, slot, active_server) VALUES (?, ?, ?, ?, ?, ?)',
    [id, server, user, kind, slot ?? null, server],
  )
  return id
}

export async function idempotent(
  db: Connection, user: string, scope: string, key: string, fingerprint: string, work: () => Promise<string>,
) {
  const digest = createHash('sha256').update(fingerprint).digest('hex')
  await db.query(`
    INSERT INTO idempotency_keys (user_id, scope, request_key, fingerprint) VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE fingerprint = fingerprint
  `, [user, scope, key, digest])
  const { rows: [previous] } = await db.query<{ fingerprint: string; operation_id: string | null }>(
    'SELECT fingerprint, operation_id FROM idempotency_keys WHERE user_id = ? AND scope = ? AND request_key = ? FOR UPDATE',
    [user, scope, key],
  )
  if (previous.fingerprint !== digest) throw conflict('Idempotency-Key was used with different input')
  if (previous.operation_id) return previous.operation_id
  const id = await work()
  await db.query('UPDATE idempotency_keys SET operation_id = ? WHERE user_id = ? AND scope = ? AND request_key = ?',
    [id, user, scope, key])
  return id
}

export async function ensureIdle(db: Connection, server: Server, kind: Kind | 'settings') {
  if (server.desired_state === 'deleting' && kind !== 'delete') throw conflict('Server is being deleted')
  const active = await db.query(
    "SELECT 1 FROM operations WHERE server_id = ? AND state IN ('pending', 'running')", [server.id],
  )
  if (active.rowCount) throw conflict('Another operation is in progress')
}

export async function optIn(
  db: Connection, id: string, slot: Slot, input: { engine: Engine; image?: string }, resolveImage: () => string, storage?: DatabaseStorage,
) {
  const existing = (await slots(db, id)).find((item) => item.slot === slot)
  if (existing) {
    if (existing.state !== 'error' || existing.engine !== input.engine
      || (input.image !== undefined && existing.requested_image !== input.image)) {
      throw conflict('Database slot is already enabled')
    }
    await db.query("UPDATE database_slots SET state = 'provisioning' WHERE server_id = ? AND slot = ?", [id, slot])
    return
  }
  await db.query(`
    INSERT INTO database_slots (server_id, slot, engine, requested_image, state, storage_class, storage_size)
    VALUES (?, ?, ?, ?, 'provisioning', ?, ?)
  `, [id, slot, input.engine, resolveImage(), storage?.dbStorageClass ?? null, storage?.dbStorage ?? null])
}
