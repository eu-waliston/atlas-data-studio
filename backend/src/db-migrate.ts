import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { pool } from './db.js';

const here = dirname(fileURLToPath(import.meta.url));
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForDatabase() {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      console.log('Database connection is ready.');
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 30) break;
      const delay = Math.min(10_000, 1000 * attempt);
      console.warn(`Database not ready (attempt ${attempt}/30); retrying in ${delay} ms.`);
      await sleep(delay);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Database was not ready after 30 attempts.');
}

const migrations = [
  '001_initial.sql',
  '002_dataset_versions.sql',
  '003_ingestion_jobs.sql',
  '004_analytics_storage.sql',
  '005_production_reliability.sql',
  '006_enterprise_controls.sql'
];

try {
  await waitForDatabase();
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  for (const name of migrations) {
    const alreadyApplied = await pool.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name]);
    if (alreadyApplied.rowCount) continue;
    const sql = await readFile(resolve(here, '../migrations', name), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      await client.query('COMMIT');
      console.log('Applied migration: ' + name);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  console.log('Database migrations are up to date.');
} catch (error) {
  console.error('Migration failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
