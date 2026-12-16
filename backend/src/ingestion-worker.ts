import { createReadStream, createWriteStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { csvToParquet } from './duckdb.js';
import { uploadObjectFromFile } from './storage.js';
import { parse as parseCsv } from 'csv-parse';
import { config } from './config.js';
import { pool, query } from './db.js';
import { audit } from './utils/audit.js';
import { coerceValue, inferColumn, normalizeHeader, type DataRow } from './utils/data.js';

type IngestionJob = {
  id: string;
  workspace_id: string;
  requested_by: string;
  dataset_name: string;
  original_filename: string;
  file_path: string;
  dataset_id: string | null;
};

type NormalizedColumn = { key: string; label: string };

let shuttingDown = false;
const MAX_JSONB_ROWS = 50_000;

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? '' : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}
process.once('SIGTERM', () => { shuttingDown = true; });
process.once('SIGINT', () => { shuttingDown = true; });

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function claimNextJob(): Promise<IngestionJob | null> {
  const sql =
    'WITH candidate AS (' +
    ' SELECT id FROM ingestion_jobs ' +
    ' WHERE status=$1 OR (status=$2 AND locked_at < NOW() - make_interval(secs => $3::int))' +
    ' ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1' +
    ') ' +
    'UPDATE ingestion_jobs AS job ' +
    'SET status=$4,attempts=job.attempts+1,locked_at=NOW(),' +
    ' started_at=COALESCE(job.started_at,NOW()),processed_rows=0,total_rows=0,' +
    ' error_message=NULL,updated_at=NOW() ' +
    'FROM candidate WHERE job.id=candidate.id ' +
    'RETURNING job.id,job.workspace_id,job.requested_by,job.dataset_name,' +
    ' job.original_filename,job.file_path,job.dataset_id';
  const result = await query<IngestionJob>(sql, ['queued', 'processing', 180, 'processing']);
  return result.rows[0] ?? null;
}

async function detectDelimiter(filePath: string): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const readResult = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, readResult.bytesRead).toString('utf8').replace(/^\uFEFF/, '');
    const firstLine = head.split(/\r?\n/, 1)[0] ?? '';
    const candidates = [',', ';', '\t', '|'];
    return candidates.sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0] ?? ',';
  } finally {
    await handle.close();
  }
}

function normalizeRow(source: Record<string, unknown>, columns: NormalizedColumn[]): DataRow {
  const output: DataRow = {};
  for (const column of columns) {
    const value = source[column.key] ?? null;
    const identifierField = /(^|_)(id|cep|cpf|cnpj|zip|postal|telefone|phone|codigo|code|sku)(_|$)/i.test(column.key);
    output[column.key] = identifierField && value !== null && String(value).trim() !== ''
      ? String(value).trim()
      : coerceValue(value);
  }
  return output;
}

async function processJob(job: IngestionJob) {
  let datasetId: string | null = job.dataset_id;
  let processedRows = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  const normalizedCsvPath = job.file_path + '.normalized.csv';
  const parquetPath = job.file_path + '.parquet';
  const normalizedStream = createWriteStream(normalizedCsvPath, { encoding: 'utf8' });
  let normalizedStreamFinished = false;
  let useJsonbStorage = true;

  try {
    // A recuperação recomeça do arquivo original para não duplicar registros.
    if (datasetId) {
      await query('DELETE FROM datasets WHERE id=$1', [datasetId]);
      datasetId = null;
      await query('UPDATE ingestion_jobs SET dataset_id=NULL WHERE id=$1', [job.id]);
    }

    heartbeat = setInterval(() => {
      void query(
        'UPDATE ingestion_jobs SET locked_at=NOW(),updated_at=NOW() WHERE id=$1 AND status=$2',
        [job.id, 'processing']
      ).catch((error) => console.error('Falha ao renovar lease do job', job.id, error));
    }, 30_000);
    heartbeat.unref();

    let normalizedColumns: NormalizedColumn[] = [];
    let datasetColumns: ReturnType<typeof inferColumn>[] = [];
    const sampleRows: DataRow[] = [];
    const pendingRows: DataRow[] = [];
    let totalRows = 0;
    let initialized = false;

    const flushRows = async (rows: DataRow[]) => {
      if (!rows.length) return;
      if (!datasetId) throw new Error('Dataset não inicializado para persistência.');

      if (useJsonbStorage && processedRows + rows.length > MAX_JSONB_ROWS) {
        await query('DELETE FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2', [datasetId, 1]);
        useJsonbStorage = false;
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (useJsonbStorage) {
        for (let start = 0; start < rows.length; start += 250) {
          const batch = rows.slice(start, start + 250);
          const values: unknown[] = [];
          const placeholders = batch.map((row, index) => {
            const offset = index * 4;
            values.push(datasetId, 1, processedRows + start + index, JSON.stringify(row));
            return '($' + (offset + 1) + ',$' + (offset + 2) + ',$' + (offset + 3) + ',$' + (offset + 4) + '::jsonb)';
          });
          await client.query(
            'INSERT INTO dataset_rows(dataset_id,version_number,row_index,data) VALUES ' + placeholders.join(','),
            values
          );
        }
        }

        processedRows += rows.length;
        await client.query(
          'UPDATE ingestion_jobs SET processed_rows=$2,locked_at=NOW(),updated_at=NOW() WHERE id=$1',
          [job.id, processedRows]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };

    const initializeDataset = async () => {
      if (initialized) return;
      if (!normalizedColumns.length) throw new Error('O CSV não possui cabeçalhos válidos.');
      if (!sampleRows.length) throw new Error('O CSV não contém registros de dados.');

      datasetColumns = normalizedColumns.map((column) =>
        inferColumn(column.key, column.label, sampleRows.map((row) => row[column.key]))
      );

      const created = await query<{ id: string }>(
        'INSERT INTO datasets(workspace_id,name,original_filename,file_type,row_count,column_count,columns,created_by) ' +
        'VALUES($1,$2,$3,$4,0,$5,$6::jsonb,$7) RETURNING id',
        [job.workspace_id, job.dataset_name, job.original_filename, 'csv', datasetColumns.length, JSON.stringify(datasetColumns), job.requested_by]
      );
      datasetId = created.rows[0].id;

      await query(
        'INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,created_by) ' +
        'VALUES($1,1,NULL,$2::jsonb,0,$3,$4)',
        [datasetId, JSON.stringify(datasetColumns), 'Importação CSV assíncrona', job.requested_by]
      );
      await query('UPDATE ingestion_jobs SET dataset_id=$2,updated_at=NOW() WHERE id=$1', [job.id, datasetId]);
      initialized = true;

      await flushRows(sampleRows.splice(0, sampleRows.length));
    };

    const delimiter = await detectDelimiter(job.file_path);
    const parser = createReadStream(job.file_path).pipe(parseCsv({
      bom: true,
      delimiter,
      columns: (headers: string[]) => {
        const used = new Set<string>();
        normalizedColumns = headers.map((header, index) => normalizeHeader(header, index, used));
        normalizedStream.write(normalizedColumns.map((column) => csvCell(column.key)).join(',') + '\n');
        return normalizedColumns.map((column) => column.key);
      },
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
      max_record_size: 1024 * 1024
    }));

    for await (const record of parser as AsyncIterable<Record<string, unknown>>) {
      const row = normalizeRow(record, normalizedColumns);
      if (!normalizedStream.write(normalizedColumns.map((column) => csvCell(row[column.key])).join(',') + '\n')) {
        await once(normalizedStream, 'drain');
      }
      totalRows += 1;
      if (totalRows > config.maxAsyncDatasetRows) {
        throw new Error('O arquivo ultrapassou o limite de ' + config.maxAsyncDatasetRows.toLocaleString('pt-BR') + ' linhas.');
      }

      if (!initialized) {
        sampleRows.push(row);
        if (sampleRows.length >= 1000) await initializeDataset();
      } else {
        pendingRows.push(row);
        if (pendingRows.length >= 500) await flushRows(pendingRows.splice(0, pendingRows.length));
      }
    }

    normalizedStream.end();
    await finished(normalizedStream);
    normalizedStreamFinished = true;

    if (!totalRows) throw new Error('O arquivo CSV não contém linhas de dados.');
    if (!initialized) await initializeDataset();
    if (pendingRows.length) await flushRows(pendingRows.splice(0, pendingRows.length));
    if (!datasetId) throw new Error('Não foi possível criar o dataset.');

    await query(
      'UPDATE datasets SET row_count=$2,column_count=$3,columns=$4::jsonb,updated_at=NOW() WHERE id=$1',
      [datasetId, processedRows, datasetColumns.length, JSON.stringify(datasetColumns)]
    );
    await query(
      'UPDATE dataset_versions SET row_count=$2,columns=$3::jsonb WHERE dataset_id=$1 AND version_number=1',
      [datasetId, processedRows, JSON.stringify(datasetColumns)]
    );
    const objectPrefix = 'workspaces/' + job.workspace_id + '/datasets/' + datasetId + '/versions/1';
    const rawObjectKey = objectPrefix + '/source.csv';
    const parquetObjectKey = objectPrefix + '/data.parquet';
    await uploadObjectFromFile(job.file_path, rawObjectKey, 'text/csv; charset=utf-8');
    await csvToParquet(normalizedCsvPath, parquetPath, ',', datasetColumns);
    await uploadObjectFromFile(parquetPath, parquetObjectKey, 'application/vnd.apache.parquet');
    await query(
      'UPDATE dataset_versions SET raw_object_key=$3,storage_object_key=$4,storage_format=$5 WHERE dataset_id=$1 AND version_number=$2',
      [datasetId, 1, rawObjectKey, parquetObjectKey, 'parquet']
    );
    await unlink(parquetPath).catch(() => undefined);

    await audit({
      workspaceId: job.workspace_id,
      actorId: job.requested_by,
      action: 'dataset.import.completed',
      entityType: 'dataset',
      entityId: datasetId,
      metadata: { rows: processedRows, columns: datasetColumns.length, filename: job.original_filename }
    }).catch((error) => console.error('Falha ao registrar auditoria da importação', job.id, error));

    await query(
      'UPDATE ingestion_jobs SET status=$3,total_rows=$2,processed_rows=$2,' +
      'finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1',
      [job.id, processedRows, 'completed']
    );
    console.log('Ingestion job ' + job.id + ' completed: ' + processedRows + ' rows');
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'Falha desconhecida durante a importação.';
    if (datasetId) {
      await query('DELETE FROM datasets WHERE id=$1', [datasetId]).catch((cleanupError) =>
        console.error('Falha ao remover dataset parcial', datasetId, cleanupError)
      );
    }
    await query(
      'UPDATE ingestion_jobs SET status=$3,error_message=$2,finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1',
      [job.id, message, 'failed']
    ).catch((updateError) => console.error('Falha ao atualizar job com erro', job.id, updateError));
    console.error('Ingestion job ' + job.id + ' failed:', error);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (!normalizedStreamFinished) {
      normalizedStream.end();
      await finished(normalizedStream).catch(() => undefined);
    }
    await unlink(job.file_path).catch(() => undefined);
    await unlink(normalizedCsvPath).catch(() => undefined);
    await unlink(parquetPath).catch(() => undefined);
  }
}

async function main() {
  console.log('Atlas CSV ingestion worker started.');
  while (!shuttingDown) {
    try {
      const job = await claimNextJob();
      if (job) await processJob(job);
      else await sleep(1200);
    } catch (error) {
      console.error('Ingestion worker loop failed:', error);
      await sleep(2500);
    }
  }
  await pool.end();
  console.log('Atlas CSV ingestion worker stopped.');
}

void main().catch(async (error) => {
  console.error('Fatal ingestion worker error:', error);
  await pool.end();
  process.exitCode = 1;
});