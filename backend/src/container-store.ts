import { createHash, randomUUID } from 'node:crypto'
import type { Connection, Database, Query } from './db.ts'
import type { Engine, Plan } from './catalog.ts'
import { defaultSpec, type ContainerSpec } from './container-spec.ts'
import { ApiError } from './errors.ts'

export type Slot = 'sql' | 'redis'
export type Kind = 'create' | 'start' | 'stop' | 'delete' | 'database' | 'restart'
export type Permission = 'read' | 'manage' | 'logs' | 'files' | 'console' | 'database_connection'
export type Capability = 'logs' | 'files' | 'env' | 'secrets' | 'databases' | 'console' | 'velocity' | 'plugins'
export const baseCapabilities: Capability[] = ['logs', 'files', 'env', 'secrets', 'databases']

type Json<T> = string | T

export interface Container {
  id: string
  owner_id: string
  name: string
  template: string | null
  namespace: string
  resource_name: string
  storage_class: string
  plan: Json<Plan>
  spec: Json<Partial<ContainerSpec>>
  template_config: Json<unknown> | null
  resolved_image: string | null
  desired_state: 'stopped' | 'running' | 'deleting'
  observed_state: string
  deleted_at: Date | null
}

const json = <T>(value: Json<T>): T => typeof value === 'string' ? JSON.parse(value) as T : value

export function containerPlan(container: Container) {
  return json(container.plan)
}

/** The stored spec merged over the defaults. */
export function containerSpec(container: Container): ContainerSpec {
  const stored = json(container.spec)
  return { ...defaultSpec, ...stored, env: { ...stored.env } }
}

export function templateConfig<T>(container: Container): T | null {
  return container.template_config === null ? null : json(container.template_config as Json<T>)
}

export interface Placement {
  /** Namespace per security profile. */
  namespaces: { restricted: string; minecraft: string }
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
  container_id: string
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
  const { rowCount } = await db.query('SELECT container_id FROM container_file_operations WHERE container_id = ?' + locking, [id])
  if (!rowCount) throw new Error('Missing container file operation lock')
}

export async function authorize(db: Query, user: string, id: string, permission: Permission, lock = false, includeDeleted = false) {
  const { rows: [container] } = await db.query<Container>(
    'SELECT * FROM containers WHERE id = ?' + (lock ? ' FOR UPDATE' : ''), [checkId(id)],
  )
  if (!container || (container.deleted_at && !includeDeleted)) {
    throw new ApiError(404, 'not_found', 'Container not found')
  }
  if (container.owner_id !== user) {
    const grant = await db.query(
      'SELECT 1 FROM container_permissions WHERE container_id = ? AND user_id = ? AND permission = ?',
      [container.id, user, permission],
    )
    if (!grant.rowCount) throw new ApiError(403, 'forbidden', 'Container permission required')
  }
  return container
}

export async function slots(db: Query, id: string) {
  const { rows } = await db.query<DatabaseSlot>('SELECT * FROM database_slots WHERE container_id = ?', [id])
  return rows
}

export function publicSlots(rows: DatabaseSlot[]) {
  return Object.fromEntries((['sql', 'redis'] as const).map((slot) => {
    const row = rows.find((item) => item.slot === slot)
    return [slot, row ? { state: row.state, engine: row.engine, image: row.requested_image, resolvedImage: row.resolved_image } : { state: 'disabled' }]
  }))
}

export async function enqueue(db: Connection, user: string, container: string, kind: Kind, slot?: Slot) {
  const id = randomUUID()
  await db.query(
    'INSERT INTO operations (id, container_id, user_id, kind, slot, active_container) VALUES (?, ?, ?, ?, ?, ?)',
    [id, container, user, kind, slot ?? null, container],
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

export async function ensureIdle(db: Connection, container: Container, kind: Kind | 'settings') {
  if (container.desired_state === 'deleting' && kind !== 'delete') throw conflict('Container is being deleted')
  const active = await db.query(
    "SELECT 1 FROM operations WHERE container_id = ? AND state IN ('pending', 'running')", [container.id],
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
    await db.query("UPDATE database_slots SET state = 'provisioning' WHERE container_id = ? AND slot = ?", [id, slot])
    return
  }
  await db.query(`
    INSERT INTO database_slots (container_id, slot, engine, requested_image, state, storage_class, storage_size)
    VALUES (?, ?, ?, ?, 'provisioning', ?, ?)
  `, [id, slot, input.engine, resolveImage(), storage?.dbStorageClass ?? null, storage?.dbStorage ?? null])
}
