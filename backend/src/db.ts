import mysql, { type PoolConnection, type ResultSetHeader } from 'mysql2/promise'

export interface Query {
  query<T = unknown>(sql: string, values?: (string | number | null)[]): Promise<{ rows: T[]; rowCount: number }>
}

function queries(client: Pick<PoolConnection, 'execute'>): Query {
  return {
    async query<T>(sql: string, values: (string | number | null)[] = []) {
      const [result] = await client.execute(sql, values)
      if (Array.isArray(result)) return { rows: result as T[], rowCount: result.length }
      return { rows: [], rowCount: (result as ResultSetHeader).affectedRows }
    },
  }
}

export interface Connection extends Query {
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(broken?: boolean): void
}

export interface Database extends Query {
  connect(): Promise<Connection>
  end(): Promise<void>
}

export function openDatabase(url: string, ca?: string): Database {
  const connection = new URL(url)
  if (connection.protocol !== 'mysql:' && connection.protocol !== 'mariadb:') {
    throw new Error('DATABASE_URL must use the mysql or mariadb scheme')
  }
  connection.protocol = 'mysql:'
  const pool = mysql.createPool({
    uri: connection.href, timezone: 'Z', connectTimeout: 5000,
    ...(ca ? { ssl: { ca, rejectUnauthorized: true, verifyIdentity: true } } : {}),
  })
  return {
    ...queries(pool),
    async connect() {
      const client = await pool.getConnection()
      return {
        ...queries(client),
        begin: () => client.beginTransaction(),
        commit: () => client.commit(),
        rollback: () => client.rollback(),
        release: (broken) => broken ? client.destroy() : client.release(),
      }
    },
    end: () => pool.end(),
  }
}
