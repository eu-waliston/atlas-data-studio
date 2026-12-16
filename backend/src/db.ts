import pg from 'pg';
import { readFileSync } from 'node:fs';
import { config } from './config.js';

const { Pool } = pg;
export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 12,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  ssl: config.databaseSsl
    ? {
        rejectUnauthorized: true,
        ...(config.databaseSslRootCert ? { ca: readFileSync(config.databaseSslRootCert, 'utf8') } : {})
      }
    : undefined
});

pool.on('error', (error) => {
  console.error('Unexpected PostgreSQL pool error', error);
});

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) {
  return pool.query<T>(text, values);
}
