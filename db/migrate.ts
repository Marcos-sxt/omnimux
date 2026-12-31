import { config as loadDotenv } from 'dotenv';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(__dirname, '../.env') });

const MIGRATIONS_DIR = resolve(__dirname, 'migrations');

export async function ensureDatabaseExists(connectionString: string): Promise<void> {
  // On managed Postgres (Neon, Supabase, Prisma Postgres), the target DB already exists
  // and connecting to /postgres may be restricted. Probe the target DB first.
  const probePool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    await probePool.query('SELECT 1');
    return;
  } catch (err) {
    const pgErr = err as { code?: string };
    if (pgErr?.code !== '3D000') {
      throw err;
    }
  } finally {
    await probePool.end();
  }

  const url = new URL(connectionString);
  const dbName = url.pathname.replace(/^\//, '');
  if (!dbName || !/^[a-zA-Z0-9_]+$/.test(dbName)) {
    throw new Error(`Invalid database name in DATABASE_URL: ${dbName}`);
  }
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = '/postgres';

  const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
  try {
    const exists = await adminPool.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists`,
      [dbName],
    );
    if (!exists.rows[0]?.exists) {
      await adminPool.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await adminPool.end();
  }
}

export async function runMigrations(
  connectionString: string,
  mode: 'up' | 'reset' = 'up',
  quiet = false,
): Promise<void> {
  await ensureDatabaseExists(connectionString);
  const pool = new pg.Pool({ connectionString });

  try {
    if (mode === 'reset') {
      if (!quiet) console.log('Resetting public schema...');
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedRes = await pool.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      if (applied.has(file)) {
        if (!quiet) console.log(`Already applied: ${file}`);
        continue;
      }
      const sql = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8');
      if (!quiet) console.log(`Applying migration: ${file}`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        if (!quiet) console.log(`Applied: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
    if (!quiet) console.log('✅ Database migrations up to date.');
  } finally {
    await pool.end();
  }
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const mode = (process.argv[2] === 'reset' ? 'reset' : 'up') as 'up' | 'reset';
  const dbUrl =
    process.argv[3] ??
    process.env.DATABASE_URL ??
    'postgres://omnibus:omnibus@127.0.0.1:5432/omnibus';
  runMigrations(dbUrl, mode).catch((err) => {
    console.error('❌ Migration failed:', err);
    process.exit(1);
  });
}
