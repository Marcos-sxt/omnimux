import pg from 'pg';

export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ';

export class Database {
  public readonly pool: pg.Pool;

  constructor(connectionString: string) {
    const isServerless = Boolean(process.env.VERCEL);
    this.pool = new pg.Pool({
      connectionString,
      ...(isServerless
        ? {
            max: 5,
            idleTimeoutMillis: 20_000,
            connectionTimeoutMillis: 10_000,
            allowExitOnIdle: true,
          }
        : {}),
    });
    this.pool.on('error', (err) => {
      console.error('PostgreSQL pool idle client error:', err.message);
    });
  }

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  async withTransaction<T>(
    fn: (client: pg.PoolClient) => Promise<T>,
    isolation: IsolationLevel = 'READ COMMITTED',
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async withAdvisoryLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [lockName]);
      return await fn();
    } finally {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [lockName]);
      } finally {
        client.release();
      }
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

