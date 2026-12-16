import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';

const sizes = process.env.BENCHMARK_ROWS
  ? process.env.BENCHMARK_ROWS.split(',').map(v => Number(v.trim())).filter(v => Number.isInteger(v) && v > 0)
  : [100_000, 500_000, 1_000_000, 2_000_000];
const directory = await mkdtemp(join(tmpdir(), 'atlas-duckdb-benchmark-'));
const instance = await DuckDBInstance.create(':memory:', {
  threads: process.env.DUCKDB_THREADS ?? '4',
  memory_limit: process.env.DUCKDB_MEMORY_LIMIT ?? '2GB',
  temp_directory: directory
});
const connection = await instance.connect();
const results: Array<Record<string, unknown>> = [];
try {
  for (const rows of sizes) {
    const parquet = join(directory, 'dataset-' + rows + '.parquet');
    const startWrite = performance.now();
    await connection.run(`COPY (SELECT i::BIGINT AS order_id,(i%100)::INTEGER AS region_id,(i%1000)::DOUBLE/10 AS revenue,(i%7)::INTEGER AS category_id FROM range(${rows}) t(i)) TO '${parquet}' (FORMAT PARQUET,COMPRESSION ZSTD)`);
    const writeMs = Number((performance.now() - startWrite).toFixed(2));
    const startQuery = performance.now();
    const reader = await connection.runAndReadAll(`SELECT region_id,COUNT(*) AS records,SUM(revenue) AS revenue FROM read_parquet('${parquet}') GROUP BY region_id ORDER BY revenue DESC LIMIT 20`);
    try { reader.getRowsJS(); } finally { reader.closeSync(); }
    results.push({ rows, writeMs, queryMs: Number((performance.now() - startQuery).toFixed(2)), parquetBytes: (await stat(parquet)).size, processRssBytes: process.memoryUsage().rss });
  }
  process.stdout.write(JSON.stringify({ engine: 'DuckDB', results }, null, 2) + '\n');
} finally {
  connection.disconnectSync();
  instance.closeSync();
  await rm(directory,{recursive:true,force:true});
}
