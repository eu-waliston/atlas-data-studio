import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pool, query } from './db.js';
import { withLocalParquet, sqlIdentifier, sqlLiteral } from './duckdb.js';
import { uploadObjectFromFile } from './storage.js';
import { audit } from './utils/audit.js';
import type { DatasetColumn } from './types.js';

type Job = { id: string; workspace_id: string; dataset_id: string; requested_by: string; job_type: 'transform'|'export'; version_number: number; payload: { operations?: Array<Record<string, unknown>> } };
type ColumnState = DatasetColumn & { expression: string };
let stopping = false;
process.once('SIGTERM', () => { stopping = true; });
process.once('SIGINT', () => { stopping = true; });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function claimJob(): Promise<Job|null> {
  await query("UPDATE dataset_jobs SET status='failed',error_message='Worker lease expirou após três tentativas.',finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE status='processing' AND attempts>=3 AND locked_at < NOW() - INTERVAL '5 minutes'");
  const result = await query<Job>(
    `WITH candidate AS (
      SELECT id FROM dataset_jobs
      WHERE status='queued' OR (status='processing' AND attempts < 3 AND locked_at < NOW() - INTERVAL '5 minutes')
      ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE dataset_jobs j SET status='processing',attempts=j.attempts+1,locked_at=NOW(),
      started_at=COALESCE(j.started_at,NOW()),error_message=NULL,updated_at=NOW()
    FROM candidate WHERE j.id=candidate.id
    RETURNING j.id,j.workspace_id,j.dataset_id,j.requested_by,j.job_type,j.version_number,j.payload`
  );
  return result.rows[0] ?? null;
}

function sqlValue(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return sqlLiteral(value);
  throw new Error('Valor de transformação não suportado.');
}

function normalizedKey(value: string) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,48);
}

function applyOperations(columns: DatasetColumn[], operations: Array<Record<string, unknown>>) {
  const result: ColumnState[] = columns.map(column => ({ ...column, expression: sqlIdentifier(column.key) }));
  for (const operation of operations) {
    const type = String(operation.type);
    if (type === 'rename') {
      const index = result.findIndex(column => column.key === String(operation.from));
      if (index < 0) throw new Error('Coluna inexistente na transformação.');
      const key = normalizedKey(String(operation.to));
      if (!key || result.some((column, i) => i !== index && column.key === key)) throw new Error('Nome de coluna inválido ou duplicado.');
      result[index] = { ...result[index], key, label: String(operation.to) };
    } else if (type === 'drop') {
      const index = result.findIndex(column => column.key === String(operation.column));
      if (index < 0) throw new Error('Coluna inexistente na transformação.');
      result.splice(index, 1);
    } else if (type === 'trim') {
      const column = result.find(item => item.key === String(operation.column));
      if (!column || column.type !== 'text') throw new Error('Aparar espaços exige coluna de texto.');
      column.expression = 'trim(CAST(' + column.expression + ' AS VARCHAR))';
    } else if (type === 'fill') {
      const column = result.find(item => item.key === String(operation.column));
      if (!column) throw new Error('Coluna inexistente na transformação.');
      column.expression = 'COALESCE(' + column.expression + ',' + sqlValue(operation.value) + ')';
    } else throw new Error('Tipo de transformação inválido.');
  }
  if (!result.length) throw new Error('Um dataset precisa manter ao menos uma coluna.');
  return result;
}

async function processTransform(job: Job) {
  const current = await query<{ current_version: number }>('SELECT current_version FROM datasets WHERE id=$1',[job.dataset_id]);
  if (Number(current.rows[0]?.current_version) !== job.version_number) throw new Error('A versão do dataset mudou antes do processamento. Crie um novo job sobre a versão atual.');
  const versionResult = await query<any>(
    'SELECT columns,storage_object_key,raw_object_key FROM dataset_versions WHERE dataset_id=$1 AND version_number=$2',
    [job.dataset_id, job.version_number]
  );
  const version = versionResult.rows[0];
  if (!version?.storage_object_key) throw new Error('O arquivo Parquet da versão de origem não foi encontrado.');
  const columns = applyOperations(version.columns as DatasetColumn[], job.payload.operations ?? []);
  const workDir = await mkdtemp(join(tmpdir(), 'atlas-transform-'));
  const outputPath = join(workDir, 'transformed.parquet');
  try {
    const rowCount = await withLocalParquet(version.storage_object_key, async (connection, sourcePath) => {
      const projection = columns.map(column => column.expression + ' AS ' + sqlIdentifier(column.key)).join(',');
      await connection.run(`COPY (SELECT ${projection} FROM read_parquet(${sqlLiteral(sourcePath)})) TO ${sqlLiteral(outputPath)} (FORMAT PARQUET,COMPRESSION ZSTD)`);
      const reader = await connection.runAndReadAll(`SELECT COUNT(*) AS row_count FROM read_parquet(${sqlLiteral(outputPath)})`);
      try { return Number(reader.getRows()[0]?.[0] ?? 0); } finally { reader.closeSync(); }
    });
    const versionNumberResult = await query<{ next_version: string }>(
      'SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM dataset_versions WHERE dataset_id=$1',
      [job.dataset_id]
    );
    const nextVersion = Number(versionNumberResult.rows[0]?.next_version ?? job.version_number + 1);
    const key = `workspaces/${job.workspace_id}/datasets/${job.dataset_id}/versions/${nextVersion}/data.parquet`;
    await uploadObjectFromFile(outputPath, key, 'application/vnd.apache.parquet');
    const persistedColumns = columns.map(({expression:_expression,...column})=>column);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,transformations,created_by,raw_object_key,storage_object_key,storage_format) ' +
        'VALUES($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9,$10,$11)',
        [job.dataset_id,nextVersion,job.version_number,JSON.stringify(persistedColumns),rowCount,
         'Transformação assíncrona',JSON.stringify(job.payload.operations ?? []),job.requested_by,version.raw_object_key,key,'parquet']
      );
      const updated = await client.query(
        'UPDATE datasets SET current_version=$2,columns=$3::jsonb,column_count=$4,row_count=$5,updated_at=NOW() WHERE id=$1 AND current_version=$6',
        [job.dataset_id,nextVersion,JSON.stringify(persistedColumns),columns.length,rowCount,job.version_number]
      );
      if (updated.rowCount !== 1) throw new Error('A versão atual foi alterada durante a transformação. O resultado não foi publicado.');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    await query('UPDATE dataset_jobs SET processed_rows=$2 WHERE id=$1',[job.id,rowCount]);
    await audit({workspaceId:job.workspace_id,actorId:job.requested_by,action:'dataset.transform.completed',entityType:'dataset',entityId:job.dataset_id,metadata:{version:nextVersion,rows:rowCount}});
  } finally {
    await rm(workDir,{recursive:true,force:true});
  }
}

async function processExport(job: Job) {
  const versionResult = await query<any>(
    'SELECT columns,storage_object_key,row_count FROM dataset_versions WHERE dataset_id=$1 AND version_number=$2',
    [job.dataset_id,job.version_number]
  );
  const version = versionResult.rows[0];
  if (!version?.storage_object_key) throw new Error('O arquivo Parquet da versão de origem não foi encontrado.');
  const columns = version.columns as DatasetColumn[];
  const workDir = await mkdtemp(join(tmpdir(),'atlas-export-'));
  const outputPath = join(workDir,'dataset.csv');
  try {
    await withLocalParquet(version.storage_object_key, async(connection,sourcePath) => {
      const projection = columns.map(column => {
        const value = 'CAST(' + sqlIdentifier(column.key) + ' AS VARCHAR)';
        const safe = `CASE WHEN substr(${value},1,1) IN ('=','+','@','-') OR substr(${value},1,1) IN (chr(9),chr(13)) THEN chr(39)||${value} ELSE ${value} END`;
        return safe + ' AS ' + sqlIdentifier(column.label);
      }).join(',');
      await connection.run(`COPY (SELECT ${projection} FROM read_parquet(${sqlLiteral(sourcePath)})) TO ${sqlLiteral(outputPath)} (FORMAT CSV,HEADER true,DELIMITER ',')`);
    });
    const key = `workspaces/${job.workspace_id}/datasets/${job.dataset_id}/exports/${job.id}.csv`;
    const uploaded = await uploadObjectFromFile(outputPath,key,'text/csv; charset=utf-8');
    await query('UPDATE dataset_jobs SET result_object_key=$2,result_filename=$3,processed_rows=$4 WHERE id=$5',
      [job.dataset_id,key,'atlas-export-' + job.dataset_id + '.csv',Number(version.row_count),job.id]);
    await audit({workspaceId:job.workspace_id,actorId:job.requested_by,action:'dataset.export.completed',entityType:'dataset',entityId:job.dataset_id,metadata:{bytes:uploaded.size,format:'csv',version:job.version_number}});
  } finally {
    await rm(workDir,{recursive:true,force:true});
  }
}

async function processJob(job: Job) {
  const heartbeat = setInterval(() => {
    void query("UPDATE dataset_jobs SET locked_at=NOW(),updated_at=NOW() WHERE id=$1 AND status='processing'",[job.id])
      .catch(error => console.error('Could not renew dataset job lease',job.id,error));
  },30_000);
  heartbeat.unref();
  try {
    if (job.job_type === 'transform') await processTransform(job);
    else await processExport(job);
    await query("UPDATE dataset_jobs SET status='completed',finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1",[job.id]);
    console.log('Dataset job completed:',job.id,job.job_type);
  } catch(error) {
    const message=error instanceof Error?error.message.slice(0,1000):'Falha desconhecida no job.';
    await query("UPDATE dataset_jobs SET status='failed',error_message=$2,finished_at=NOW(),locked_at=NULL,updated_at=NOW() WHERE id=$1",[job.id,message]).catch(e=>console.error('Could not update failed job',e));
    console.error('Dataset job failed:',job.id,error);
  } finally { clearInterval(heartbeat); }
}

async function main() {
  console.log('Atlas dataset processing worker started.');
  while(!stopping) {
    try { const job=await claimJob(); if(job) await processJob(job); else await sleep(1200); }
    catch(error) { console.error('Processing worker loop failed:',error); await sleep(2500); }
  }
  console.log('Atlas dataset processing worker stopped.');
}
void main().catch(error=>{console.error('Fatal processing worker error:',error);process.exitCode=1;});
