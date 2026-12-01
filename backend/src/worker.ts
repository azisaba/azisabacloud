import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import type { Connection, Database } from './db.ts'
import { lockFileOperations, slots, type DatabaseSlot, type Operation, type Server } from './server-store.ts'

export interface Provisioner {
  game(server: Server, running: boolean): Promise<void>
  stop(server: Server): Promise<void>
  database(server: Server, slot: DatabaseSlot, persistImage: (image: string) => Promise<void>): Promise<void>
  delete(server: Server, databases: DatabaseSlot[]): Promise<void>
  observe(server: Server): Promise<string>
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
      // servers of a single user cannot block everyone else. Reserve the user
      // before any await so parallel slots see the reservation.
      if (busyUsers.has(operation.user_id)) continue
      busyUsers.add(operation.user_id)
      try {
        const lock = createHash('sha256').update('azisabacloud/worker/' + operation.server_id).digest('hex')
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
          const { rows: [server] } = await db.query<Server>('SELECT * FROM servers WHERE id = ?', [operation.server_id])
          await execute(db, runtime, operation, server)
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
      'SELECT COUNT(*) AS total FROM server_file_leases WHERE server_id = ? AND expires_at > UTC_TIMESTAMP(6)', [id],
    )
    if (!Number(active.total)) break
    await delay(1000)
  }
  await connection.query('DELETE FROM server_file_leases WHERE server_id = ?', [id])
}

async function execute(connection: Connection, runtime: Provisioner, operation: Operation, server: Server) {
  let observed: string | undefined
  let database: DatabaseSlot | undefined
  let failure: string | undefined
  try {
    const databases = await slots(connection, server.id)
    if (operation.kind === 'delete') {
      // Deletion is already committed. Wait for file requests that saw the previous state.
      // Taking the exclusive lock waits for requests that are registering a lease;
      // later requests see the deletion and are rejected.
      await connection.begin()
      try {
        await lockFileOperations(connection, server.id, true)
        await connection.commit()
      } catch (error) {
        await connection.rollback()
        throw error
      }
      await waitForFileLeases(connection, server.id)
      await runtime.delete(server, databases)
    } else if (operation.kind === 'stop') {
      await runtime.stop(server)
      observed = 'stopped'
    } else if (operation.kind === 'restart') {
      // Persist the phase before starting so a replacement worker only resumes startup.
      if (server.observed_state !== 'starting') {
        await runtime.stop(server)
        await connection.query("UPDATE servers SET observed_state = 'starting' WHERE id = ?", [server.id])
      }
      await runtime.game({ ...server, observed_state: 'starting' }, true)
      observed = 'running'
    } else if (operation.kind === 'start' || operation.kind === 'create') {
      await runtime.game(server, operation.kind === 'start')
      observed = operation.kind === 'start' ? 'running' : 'stopped'
    }
    if (operation.kind === 'database' || operation.kind === 'create') {
      for (const slot of databases) {
        if (slot.state === 'ready' || (operation.slot && operation.slot !== slot.slot)) continue
        database = slot
        await runtime.database(server, slot, async (image) => {
          await connection.query('UPDATE database_slots SET resolved_image = ? WHERE server_id = ? AND slot = ?',
            [image, server.id, slot.slot])
        })
        await connection.query("UPDATE database_slots SET state = 'ready' WHERE server_id = ? AND slot = ?",
          [server.id, slot.slot])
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
      await db.query("UPDATE database_slots SET state = 'error' WHERE server_id = ? AND slot = ?", [server.id, database.slot])
    }
    if (failure && operation.kind === 'create') {
      await db.query("UPDATE database_slots SET state = 'error' WHERE server_id = ? AND state = 'provisioning'", [server.id])
    }
    if (operation.kind === 'delete' && !failure) {
      await db.query('UPDATE servers SET deleted_at = UTC_TIMESTAMP(6) WHERE id = ?', [server.id])
    } else if (operation.kind !== 'database') {
      await db.query('UPDATE servers SET observed_state = ? WHERE id = ?', [observed ?? 'error', server.id])
    }
    await db.query('UPDATE operations SET state = ?, active_server = NULL, finished_at = UTC_TIMESTAMP(6), failure_reason = ? WHERE id = ?',
      [failure ? 'failed' : 'succeeded', failure ?? null, operation.id])
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  }
}

export async function reconcile(pool: Database, runtime: Provisioner) {
  const { rows } = await pool.query<Server>(`
    SELECT s.* FROM servers s WHERE deleted_at IS NULL AND desired_state <> 'deleting'
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.state IN ('pending', 'running'))
  `)
  for (const server of rows) {
    const state = await runtime.observe(server).catch(() => undefined)
    if (!state || state === server.observed_state) continue
    await pool.query(`
      UPDATE servers s SET observed_state = ?
      WHERE id = ? AND desired_state = ? AND observed_state = ?
      AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.state IN ('pending', 'running'))
    `, [state, server.id, server.desired_state, server.observed_state])
  }
}

async function watchServers(pool: Database, runtime: Provisioner, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await reconcile(pool, runtime)
      await pool.query('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP(6) LIMIT 1000')
      await pool.query('DELETE FROM server_file_leases WHERE expires_at <= UTC_TIMESTAMP(6) LIMIT 1000')
    } catch (e) {
      console.error('Server observation failed', e)
    }
    await delay(15000, undefined, { signal }).catch(() => {})
  }
}

export async function work(pool: Database, runtime: Provisioner, signal: AbortSignal, concurrency = 4) {
  const watcher = watchServers(pool, runtime, signal)
  const busyUsers = new Set<string>()
  // Several slots run operations for different servers and users in parallel.
  // The per-server GET_LOCK keeps each server's operations serialized.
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
