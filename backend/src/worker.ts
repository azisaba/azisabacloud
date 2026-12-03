import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import type { Connection, Database } from './db.ts'
import { lockFileOperations, slots, type Container, type DatabaseSlot, type Operation } from './container-store.ts'

export interface Provisioner {
  container(container: Container, running: boolean, databases: DatabaseSlot[], persistImage: (image: string) => Promise<void>): Promise<void>
  stop(container: Container): Promise<void>
  database(container: Container, slot: DatabaseSlot, persistImage: (image: string) => Promise<void>): Promise<void>
  delete(container: Container, databases: DatabaseSlot[]): Promise<void>
  observe(container: Container): Promise<string>
}

export class OperationFailure extends Error {}

export async function runOperation(pool: Database, runtime: Provisioner, busyUsers = new Set<string>()) {
  const db = await pool.connect()
  let locked: string | undefined
  let broken = false
  try {
    const { rows } = await db.query<Operation & { user_id: string }>(`
      SELECT * FROM operations WHERE state IN ('pending', 'running')
      ORDER BY created_at, id LIMIT 256
    `)
    for (const operation of rows) {
      // One user's operations occupy at most one worker slot, so slow or failing
      // containers of a single user cannot block everyone else. Reserve the user
      // before any await so parallel slots see the reservation.
      if (busyUsers.has(operation.user_id)) continue
      busyUsers.add(operation.user_id)
      try {
        const lock = createHash('sha256').update('azisabacloud/worker/' + operation.container_id).digest('hex')
        const result = await db.query<{ locked: number }>(
          'SELECT GET_LOCK(?, 0) AS locked', [lock],
        )
        if (!result.rows[0].locked) continue
        locked = lock
        const claimed = await db.query(`
          UPDATE operations SET state = 'running', started_at = COALESCE(started_at, UTC_TIMESTAMP(6))
          WHERE id = ? AND state IN ('pending', 'running')
        `, [operation.id])
        if (claimed.rowCount) {
          const { rows: [container] } = await db.query<Container>('SELECT * FROM containers WHERE id = ?', [operation.container_id])
          await execute(db, runtime, operation, container)
          return true
        }
        await db.query('SELECT RELEASE_LOCK(?)', [locked])
        locked = undefined
      } finally {
        busyUsers.delete(operation.user_id)
      }
    }
    return false
  } catch (error) {
    broken = true
    throw error
  } finally {
    if (locked) {
      try {
        await db.query('SELECT RELEASE_LOCK(?)', [locked])
      } catch {
        broken = true
      }
    }
    db.release(broken)
  }
}

async function waitForFileLeases(connection: Connection, id: string) {
  for (;;) {
    const { rows: [active] } = await connection.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM container_file_leases WHERE container_id = ? AND expires_at > UTC_TIMESTAMP(6)', [id],
    )
    if (!Number(active.total)) break
    await delay(1000)
  }
  await connection.query('DELETE FROM container_file_leases WHERE container_id = ?', [id])
}

async function execute(connection: Connection, runtime: Provisioner, operation: Operation, container: Container) {
  let observed: string | undefined
  let database: DatabaseSlot | undefined
  let failure: string | undefined
  const persistImage = async (image: string) => {
    await connection.query('UPDATE containers SET resolved_image = ? WHERE id = ?', [image, container.id])
  }
  try {
    const databases = await slots(connection, container.id)
    if (operation.kind === 'delete') {
      // Deletion is already committed. Wait for file requests that saw the previous state.
      // Taking the exclusive lock waits for requests that are registering a lease;
      // later requests see the deletion and are rejected.
      await connection.begin()
      try {
        await lockFileOperations(connection, container.id, true)
        await connection.commit()
      } catch (error) {
        await connection.rollback()
        throw error
      }
      await waitForFileLeases(connection, container.id)
      await runtime.delete(container, databases)
    } else if (operation.kind === 'stop') {
      await runtime.stop(container)
      observed = 'stopped'
    } else if (operation.kind === 'restart') {
      // Persist the phase before starting so a replacement worker only resumes startup.
      if (container.observed_state !== 'starting') {
        await runtime.stop(container)
        await connection.query("UPDATE containers SET observed_state = 'starting' WHERE id = ?", [container.id])
      }
      await runtime.container({ ...container, observed_state: 'starting' }, true, databases, persistImage)
      observed = 'running'
    } else if (operation.kind === 'start' || operation.kind === 'create') {
      await runtime.container(container, operation.kind === 'start', databases, persistImage)
      observed = operation.kind === 'start' ? 'running' : 'stopped'
    }
    if (operation.kind === 'database' || operation.kind === 'create') {
      for (const slot of databases) {
        if (slot.state === 'ready' || (operation.slot && operation.slot !== slot.slot)) continue
        database = slot
        await runtime.database(container, slot, async (image) => {
          await connection.query('UPDATE database_slots SET resolved_image = ? WHERE container_id = ? AND slot = ?',
            [image, container.id, slot.slot])
        })
        await connection.query("UPDATE database_slots SET state = 'ready' WHERE container_id = ? AND slot = ?",
          [container.id, slot.slot])
        database = undefined
      }
    }
  } catch (error) {
    failure = error instanceof OperationFailure ? error.message : 'Infrastructure operation failed'
  }

  await connection.begin()
  try {
    const db = connection
    if (failure && database) {
      await db.query("UPDATE database_slots SET state = 'error' WHERE container_id = ? AND slot = ?", [container.id, database.slot])
    }
    if (failure && operation.kind === 'create') {
      await db.query("UPDATE database_slots SET state = 'error' WHERE container_id = ? AND state = 'provisioning'", [container.id])
    }
    if (operation.kind === 'delete' && !failure) {
      await db.query('UPDATE containers SET deleted_at = UTC_TIMESTAMP(6) WHERE id = ?', [container.id])
    } else if (operation.kind !== 'database') {
      await db.query('UPDATE containers SET observed_state = ? WHERE id = ?', [observed ?? 'error', container.id])
    }
    await db.query('UPDATE operations SET state = ?, active_container = NULL, finished_at = UTC_TIMESTAMP(6), failure_reason = ? WHERE id = ?',
      [failure ? 'failed' : 'succeeded', failure ?? null, operation.id])
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  }
}

export async function reconcile(pool: Database, runtime: Provisioner) {
  const { rows } = await pool.query<Container>(`
    SELECT c.* FROM containers c WHERE deleted_at IS NULL AND desired_state <> 'deleting'
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.container_id = c.id AND o.state IN ('pending', 'running'))
  `)
  for (const container of rows) {
    const state = await runtime.observe(container).catch(() => undefined)
    if (!state || state === container.observed_state) continue
    await pool.query(`
      UPDATE containers c SET observed_state = ?
      WHERE id = ? AND desired_state = ? AND observed_state = ?
      AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.container_id = c.id AND o.state IN ('pending', 'running'))
    `, [state, container.id, container.desired_state, container.observed_state])
  }
}

async function watchContainers(pool: Database, runtime: Provisioner, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await reconcile(pool, runtime)
      await pool.query('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP(6) LIMIT 1000')
      await pool.query('DELETE FROM container_file_leases WHERE expires_at <= UTC_TIMESTAMP(6) LIMIT 1000')
    } catch (e) {
      console.error('Container observation failed', e)
    }
    await delay(15000, undefined, { signal }).catch(() => {})
  }
}

export async function work(pool: Database, runtime: Provisioner, signal: AbortSignal, concurrency = 4) {
  const watcher = watchContainers(pool, runtime, signal)
  const busyUsers = new Set<string>()
  // Several slots run operations for different containers and users in parallel.
  // The per-container GET_LOCK keeps each container's operations serialized.
  await Promise.all(Array.from({ length: concurrency }, async (_, slot) => {
    await delay(slot * 200, undefined, { signal }).catch(() => {})
    while (!signal.aborted) {
      try {
        if (await runOperation(pool, runtime, busyUsers)) continue
      } catch (e) {
        console.error('Operation worker iteration failed', e)
      }
      await delay(1000, undefined, { signal }).catch(() => {})
    }
  }))
  await watcher
}
