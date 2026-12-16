import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatasetColumn } from './types.js';
import { config } from './config.js';
import { downloadObjectToFile } from './storage.js';

export function sqlLiteral(value: string): string {
  return "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}

export function sqlIdentifier(value: string): string {
  return '"' + value.replace(/"/g, '""') + '"';
}

export async function withDuckDB<T>(callback: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
  await mkdir(config.duckdbTempDir, { recursive: true });
  const instance = await DuckDBInstance.create(':memory:', {
    threads: String(config.duckdbThreads),
    memory_limit: config.duckdbMemoryLimit,
    temp_directory: config.duckdbTempDir
  });
  const connection = await instance.connect();
  try {
    return await callback(connection);
  } finally {
    connection.disconnectSync();
    instance.closeSync();
  }
}

export async function csvToParquet(csvPath: string, parquetPath: string, delimiter: string, columns: DatasetColumn[]) {
  if (![',', ';', '\t', '|'].includes(delimiter)) throw new Error('Delimitador CSV não permitido.');
  if (!columns.length) throw new Error('Não há colunas para materializar o Parquet.');
  const projection = columns.map((column) => {
    const source = sqlIdentifier(column.key);
    const nullableText = "NULLIF(" + source + ", '')";
    let expression = nullableText;
    if (column.type === 'number') expression = 'TRY_CAST(' + nullableText + ' AS DOUBLE)';
    else if (column.type === 'boolean') expression = 'TRY_CAST(' + nullableText + ' AS BOOLEAN)';
    else if (column.type === 'date') expression = 'TRY_CAST(' + nullableText + ' AS TIMESTAMP)';
    return expression + ' AS ' + sqlIdentifier(column.key);
  }).join(', ');
  await withDuckDB(async (connection) => {
    await connection.run(
      'COPY (SELECT ' + projection +
      ' FROM read_csv_auto(' + sqlLiteral(csvPath) +
      ', header=true, delim=' + sqlLiteral(delimiter) +
      ', all_varchar=true, sample_size=-1, ignore_errors=false)) TO ' +
      sqlLiteral(parquetPath) + ' (FORMAT PARQUET, COMPRESSION ZSTD)'
    );
  });
}

export async function runParquetQuery<T = Record<string, unknown>>(objectKey: string, buildSql: (localPath: string) => string): Promise<T[]> {
  const workDir = await mkdtemp(join(tmpdir(), 'atlas-parquet-'));
  const localPath = join(workDir, 'dataset.parquet');
  try {
    await downloadObjectToFile(objectKey, localPath);
    return await withDuckDB(async (connection) => {
      const reader = await connection.runAndReadAll(buildSql(sqlLiteral(localPath)));
      try { return reader.getRowObjectsJS() as T[]; }
      finally { reader.closeSync(); }
    });
  } finally { await rm(workDir, { recursive: true, force: true }); }
}

export async function readParquetRows(objectKey: string, limit = 25, offset = 0): Promise<Record<string, unknown>[]> {
  const safeLimit = Math.max(1, Math.min(50000, Math.trunc(limit)));
  const safeOffset = Math.max(0, Math.trunc(offset));
  return runParquetQuery<Record<string, unknown>>(
    objectKey,
    (path) => 'SELECT * FROM read_parquet(' + path + ') LIMIT ' + safeLimit + ' OFFSET ' + safeOffset
  );
}

export async function withLocalParquet<T>(objectKey: string, callback: (connection: DuckDBConnection, localPath: string) => Promise<T>): Promise<T> {
  const workDir = await mkdtemp(join(tmpdir(), 'atlas-duckdb-job-'));
  const localPath = join(workDir, 'dataset.parquet');
  try {
    await downloadObjectToFile(objectKey, localPath);
    return await withDuckDB((connection) => callback(connection, localPath));
  } finally { await rm(workDir, { recursive: true, force: true }); }
}
