import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { csvToParquet, sqlIdentifier, sqlLiteral, withDuckDB } from './duckdb.js';
import type { DatasetColumn } from './types.js';

test('DuckDB SQL helpers quote values and identifiers', () => {
  assert.equal(sqlIdentifier('order "number"'), '"order ""number"""');
  assert.equal(sqlLiteral("O'Brien"), "'O''Brien'");
});

test('CSV is materialized to Parquet with declared column types', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'atlas-duckdb-test-'));
  const csvPath = join(directory, 'source.csv');
  const parquetPath = join(directory, 'output.parquet');
  const columns: DatasetColumn[] = [
    { key: 'customer_id', label: 'Customer ID', type: 'text', nullable: false },
    { key: 'amount', label: 'Amount', type: 'number', nullable: false },
    { key: 'active', label: 'Active', type: 'boolean', nullable: false }
  ];
  try {
    await writeFile(csvPath, '"customer_id","amount","active"\n"0007","19.5","true"\n"0008","5","false"\n');
    await csvToParquet(csvPath, parquetPath, ',', columns);
    const parquet = await readFile(parquetPath);
    assert.ok(parquet.byteLength > 0);
    const rows = await withDuckDB(async (connection) => {
      const reader = await connection.runAndReadAll(
        'SELECT customer_id, amount, active FROM read_parquet(' + sqlLiteral(parquetPath) + ') ORDER BY amount DESC'
      );
      try { return reader.getRowObjectsJS(); }
      finally { reader.closeSync(); }
    });
    assert.deepEqual(rows, [
      { customer_id: '0007', amount: 19.5, active: true },
      { customer_id: '0008', amount: 5, active: false }
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
