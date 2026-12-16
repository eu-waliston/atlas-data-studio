import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { parse as parseCsv } from 'csv-parse';
import { config } from './config.js';
import { pool, query } from './db.js';
import { audit } from './utils/audit.js';
import { coerceValue, normalizeHeader, type DataRow } from './utils/data.js';
import {
  classifyInferenceValue,
  createInferenceCounts,
  inferGlobalColumn,
  quarantineReasons,
  type InferenceCounts
} from './utils/inference.js';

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
type QuarantineRecord = { sourceRowNumber: number; reason: string; rawRecord: unknown[] };

let shuttingDown = false;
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

function normalizedColumnsFromHeaders(headers: string[]): NormalizedColumn[] {
  const used = new Set<string>();
  return headers.map((header, index) => normalizeHeader(header, index, used));
}

function normalizeArrayRow(values: unknown[], columns: NormalizedColumn[]): DataRow {
  const output: DataRow = {};
  for (const [index, column] of columns.entries()) {
    const value = values[index] ?? null;
    const identifierField = /(^|_)(id|cep|cpf|cnpj|zip|postal|telefone|phone|codigo|code|sku)(_|$)/i.test(column.key);
    output[column.key] = identifierField && value !== null && String(value).trim() !== ''
      ? String(value).trim()
      : coerceValue(value);
  }
  return output;
}

async function* readCsvRows(filePath: string, delimiter: string): AsyncGenerator<unknown[]> {
  const parser = createReadStream(filePath).pipe(parseCsv({
    bom: true,
    delimiter,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    max_record_size: 1024 * 1024
  }));
  for await (const record of parser as AsyncIterable<unknown[]>) yield record;
}

async function processJob(job: IngestionJob) {
  let datasetId: string | null = job.dataset_id;
  let processedRows = 0;
  let totalRows = 0;
  let quarantinedRows = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let preserveForStorageWorker = false;

  try {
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

    const delimiter = await detectDelimiter(job.file_path);
    let headers: string[] = [];
    let normalizedColumns: NormalizedColumn[] = [];
    let hasHeader = false;
    const columnCounts: InferenceCounts[] = [];
    const nullCounts: number[] = [];
    let validStructureRows = 0;

    // Pass 1: inspect every structurally valid record. No rows are persisted yet.
    for await (const values of readCsvRows(job.file_path, delimiter)) {
      if (!hasHeader) {
        headers = values.map((value) => String(value ?? ''));
        normalizedColumns = normalizedColumnsFromHeaders(headers);
        if (!normalizedColumns.length) throw new Error('O CSV não possui cabeçalhos válidos.');
        normalizedColumns.forEach(() => {
          columnCounts.push(createInferenceCounts());
          nullCounts.push(0);
        });
        hasHeader = true;
        continue;
      }

      totalRows += 1;
      if (totalRows > config.maxAsyncDatasetRows) {
        throw new Error('O arquivo ultrapassou o limite de ' + config.maxAsyncDatasetRows.toLocaleString('pt-BR') + ' linhas.');
      }
      if (values.length !== normalizedColumns.length) continue;

      const row = normalizeArrayRow(values, normalizedColumns);
      validStructureRows += 1;
      for (const [index, column] of normalizedColumns.entries()) {
        const value = row[column.key];
        const kind = classifyInferenceValue(value);
        if (!kind) nullCounts[index] += 1;
        else columnCounts[index][kind] += 1;
      }

      if (totalRows % 5000 === 0) {
        await query(
          'UPDATE ingestion_jobs SET total_rows=$2,locked_at=NOW(),updated_at=NOW() WHERE id=$1',
          [job.id, totalRows]
        );
      }
    }

    if (!hasHeader || !headers.length) throw new Error('Não foi possível identificar o cabeçalho do CSV.');
    if (!totalRows) throw new Error('O arquivo CSV não contém linhas de dados.');

    const datasetColumns = normalizedColumns.map((column, index) =>
      inferGlobalColumn(
        column.key,
        column.label,
        columnCounts[index],
        nullCounts[index] > 0 || columnCounts[index].number + columnCounts[index].boolean +
          columnCounts[index].date + columnCounts[index].text < validStructureRows
      )
    );

    // Create the dataset only after the complete file has informed its schema.
    const created = await query<{ id: string }>(
      'INSERT INTO datasets(workspace_id,name,original_filename,file_type,row_count,column_count,columns,created_by) ' +
      'VALUES($1,$2,$3,$4,0,$5,$6::jsonb,$7) RETURNING id',
      [job.workspace_id, job.dataset_name, job.original_filename, 'csv', datasetColumns.length, JSON.stringify(datasetColumns), job.requested_by]
    );
    datasetId = created.rows[0].id;
    await query(
      'INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,created_by) ' +
      'VALUES($1,1,NULL,$2::jsonb,0,$3,$4)',
      [datasetId, JSON.stringify(datasetColumns), 'Importação CSV com inferência global', job.requested_by]
    );
    await query('UPDATE ingestion_jobs SET dataset_id=$2,updated_at=NOW() WHERE id=$1', [job.id, datasetId]);

    const flushRows = async (rows: DataRow[]) => {
      if (!rows.length) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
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
        processedRows += rows.length;
        await client.query(
          'UPDATE ingestion_jobs SET processed_rows=$2,total_rows=$3,locked_at=NOW(),updated_at=NOW() WHERE id=$1',
          [job.id, processedRows, totalRows]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };

    const flushQuarantine = async (records: QuarantineRecord[]) => {
      if (!records.length) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (let start = 0; start < records.length; start += 100) {
          const batch = records.slice(start, start + 100);
          const values: unknown[] = [];
          const placeholders = batch.map((record, index) => {
            const offset = index * 5;
            values.push(datasetId, job.id, record.sourceRowNumber, record.reason, JSON.stringify(record.rawRecord));
            return '($' + (offset + 1) + ',$' + (offset + 2) + ',$' + (offset + 3) + ',$' + (offset + 4) + ',$' + (offset + 5) + '::jsonb)';
          });
          await client.query(
            'INSERT INTO dataset_quarantine_rows(dataset_id,ingestion_job_id,source_row_number,reason,raw_record) VALUES ' + placeholders.join(',') +
            ' ON CONFLICT(ingestion_job_id,source_row_number) DO NOTHING',
            values
          );
        }
        quarantinedRows += records.length;
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };

    // Pass 2: persist clean rows and preserve malformed/outlier rows with explanations.
    const pendingRows: DataRow[] = [];
    const pendingQuarantine: QuarantineRecord[] = [];
    let sourceRowNumber = 0;
    let secondPassHeader = false;
    for await (const values of readCsvRows(job.file_path, delimiter)) {
      if (!secondPassHeader) { secondPassHeader = true; continue; }
      sourceRowNumber += 1;

      if (values.length !== normalizedColumns.length) {
        pendingQuarantine.push({
          sourceRowNumber,
          reason: 'Quantidade de campos diferente do cabeçalho (' + values.length + ' recebidos; ' + normalizedColumns.length + ' esperados).',
          rawRecord: values
        });
      } else {
        const row = normalizeArrayRow(values, normalizedColumns);
        const reasons = quarantineReasons(row, datasetColumns);
        if (reasons.length) {
          pendingQuarantine.push({ sourceRowNumber, reason: reasons.join(' '), rawRecord: values });
        } else {
          pendingRows.push(row);
        }
      }

      if (pendingRows.length >= 500) await flushRows(pendingRows.splice(0, pendingRows.length));
      if (pendingQuarantine.length >= 100) await flushQuarantine(pendingQuarantine.splice(0, pendingQuarantine.length));
      if (sourceRowNumber % 5000 === 0) {
        await query(
          'UPDATE ingestion_jobs SET total_rows=$2,processed_rows=$3,locked_at=NOW(),updated_at=NOW() WHERE id=$1',
          [job.id, totalRows, processedRows]
        );
      }
    }
    if (pendingRows.length) await flushRows(pendingRows.splice(0, pendingRows.length));
    if (pendingQuarantine.length) await flushQuarantine(pendingQuarantine.splice(0, pendingQuarantine.length));

    await query(
      'UPDATE datasets SET row_count=$2,column_count=$3,columns=$4::jsonb,updated_at=NOW() WHERE id=$1',
      [datasetId, processedRows, datasetColumns.length, JSON.stringify(datasetColumns)]
    );
    await query(
      'UPDATE dataset_versions SET row_count=$2,columns=$3::jsonb WHERE dataset_id=$1 AND version_number=1',
      [datasetId, processedRows, JSON.stringify(datasetColumns)]
    );
    await audit({
      workspaceId: job.workspace_id,
      actorId: job.requested_by,
      action: 'dataset.import.completed',
      entityType: 'dataset',
      entityId: datasetId,
      metadata: {
        rows: processedRows,
        sourceRows: totalRows,
        quarantinedRows,
        columns: datasetColumns.length,
        inference: 'whole-file',
        filename: job.original_filename
      }
    }).catch((error) => console.error('Falha ao registrar auditoria da importação', job.id, error));

    await query(
      "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,source_ingestion_job_id,job_type,status,file_path,payload) " +
      "VALUES($1,$2,$3,$4,'materialize','queued',$5,$6::jsonb) " +
      "ON CONFLICT DO NOTHING",
      [job.workspace_id, job.requested_by, datasetId, job.id, job.file_path, JSON.stringify({ version: 1 })]
    );
    preserveForStorageWorker = true;

    await query(
      'UPDATE ingestion_jobs SET status=$4,total_rows=$2,processed_rows=$3,' +
      'finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1',
      [job.id, totalRows, processedRows, 'completed']
    );
    console.log(
      'Ingestion job ' + job.id + ' completed: ' + processedRows +
      ' accepted, ' + quarantinedRows + ' quarantined, ' + totalRows + ' source rows'
    );
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'Falha desconhecida durante a importação.';
    if (datasetId) {
      await query('DELETE FROM datasets WHERE id=$1', [datasetId]).catch((cleanupError) =>
        console.error('Falha ao remover dataset parcial', datasetId, cleanupError)
      );
    }
    await query(
      'UPDATE ingestion_jobs SET status=$3,error_message=$2,total_rows=$4,finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1',
      [job.id, message, 'failed', totalRows]
    ).catch((updateError) => console.error('Falha ao atualizar job com erro', job.id, updateError));
    console.error('Ingestion job ' + job.id + ' failed:', error);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (!preserveForStorageWorker) await unlink(job.file_path).catch(() => undefined);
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
