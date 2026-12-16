import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { audit } from '../utils/audit.js';
import { streamObject } from '../storage.js';
import { pipeline } from 'node:stream/promises';

export const datasetJobsRouter = Router();

const operationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rename'), from: z.string().min(1), to: z.string().trim().min(1).max(80) }),
  z.object({ type: z.literal('drop'), column: z.string().min(1) }),
  z.object({ type: z.literal('trim'), column: z.string().min(1) }),
  z.object({ type: z.literal('fill'), column: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) })
]);

datasetJobsRouter.post('/datasets/:datasetId/jobs', asyncRoute(async (req: AuthRequest, res) => {
  const datasetId = String(req.params.datasetId);
  const parsed = z.discriminatedUnion('type', [
    z.object({ type: z.literal('transform'), operations: z.array(operationSchema).min(1).max(20) }),
    z.object({ type: z.literal('export') })
  ]).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Configuração do job inválida.');

  const datasetResult = await query<any>(
    'SELECT d.id,d.workspace_id,d.current_version,d.columns,v.storage_object_key ' +
    'FROM datasets d JOIN dataset_versions v ON v.dataset_id=d.id AND v.version_number=d.current_version WHERE d.id=$1',
    [datasetId]
  );
  const dataset = datasetResult.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.', 'DATASET_NOT_FOUND');
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, parsed.data.type === 'transform' ? 'analyst' : 'viewer');
  if (!dataset.storage_object_key) {
    throw new HttpError(409, 'Esta versão ainda não possui um arquivo Parquet. Reimporte o CSV para habilitar jobs de grande volume.', 'PARQUET_NOT_AVAILABLE');
  }

  if (parsed.data.type === 'transform') {
    const keys = new Set((dataset.columns as Array<{ key: string; type: string }>).map((column) => column.key));
    const columns = dataset.columns as Array<{ key: string; type: string }>;
    for (const operation of parsed.data.operations) {
      const key = operation.type === 'rename' ? operation.from : operation.type === 'drop' ? operation.column : operation.column;
      if (!keys.has(key)) throw new HttpError(400, 'A transformação referencia uma coluna inexistente: ' + key);
      if (operation.type === 'trim' && columns.find((column) => column.key === key)?.type !== 'text') {
        throw new HttpError(400, 'A operação aparar espaços exige uma coluna de texto.');
      }
      if (operation.type === 'fill') {
        const type = columns.find((column) => column.key === key)?.type;
        if (type === 'number' && typeof operation.value !== 'number') throw new HttpError(400, 'A coluna numérica exige um valor numérico.');
        if (type === 'boolean' && typeof operation.value !== 'boolean') throw new HttpError(400, 'A coluna booleana exige true ou false.');
        if (type === 'text' && typeof operation.value !== 'string') throw new HttpError(400, 'A coluna de texto exige um valor textual.');
      }
    }
  }

  const datasetActive = await query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM dataset_jobs WHERE dataset_id=$1 AND status IN ('queued','processing')",
    [dataset.id]
  );
  if (Number(datasetActive.rows[0]?.count ?? 0) > 0) throw new HttpError(409, 'Este dataset já possui um job em andamento.');
  const active = await query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM dataset_jobs WHERE workspace_id=$1 AND status IN ('queued','processing')",
    [dataset.workspace_id]
  );
  if (Number(active.rows[0]?.count ?? 0) >= 10) throw new HttpError(429, 'O workspace já possui dez jobs em andamento.');

  let created;
  try {
    created = await query(
      'INSERT INTO dataset_jobs(workspace_id,dataset_id,requested_by,job_type,version_number,payload) ' +
      'VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id,status,job_type,version_number,created_at',
      [dataset.workspace_id, dataset.id, req.user!.id, parsed.data.type, dataset.current_version, JSON.stringify(parsed.data)]
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
      throw new HttpError(409, 'Este dataset já possui um job em andamento.');
    }
    throw error;
  }
  const job = created.rows[0];
  await audit({
    workspaceId: dataset.workspace_id,
    actorId: req.user!.id,
    action: 'dataset.job.queued',
    entityType: 'dataset_job',
    entityId: job.id,
    metadata: { type: parsed.data.type, version: dataset.current_version },
    ip: req.ip
  });
  res.status(202).json({ job });
}));

datasetJobsRouter.get('/dataset-jobs/:jobId', asyncRoute(async (req: AuthRequest, res) => {
  const result = await query<any>(
    'SELECT id,workspace_id,dataset_id,job_type,version_number,status,processed_rows,error_message,result_filename,created_at,started_at,finished_at ' +
    'FROM dataset_jobs WHERE id=$1',
    [String(req.params.jobId)]
  );
  const job = result.rows[0];
  if (!job) throw new HttpError(404, 'Job não encontrado.', 'DATASET_JOB_NOT_FOUND');
  await assertWorkspaceAccess(req.user!.id, job.workspace_id, 'viewer');
  res.json({ job });
}));

datasetJobsRouter.get('/dataset-jobs/:jobId/download', asyncRoute(async (req: AuthRequest, res) => {
  const result = await query<any>(
    'SELECT id,workspace_id,status,result_object_key,result_filename FROM dataset_jobs WHERE id=$1',
    [String(req.params.jobId)]
  );
  const job = result.rows[0];
  if (!job) throw new HttpError(404, 'Job não encontrado.', 'DATASET_JOB_NOT_FOUND');
  await assertWorkspaceAccess(req.user!.id, job.workspace_id, 'viewer');
  if (job.status !== 'completed' || !job.result_object_key) throw new HttpError(409, 'O arquivo ainda não está disponível.');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + String(job.result_filename ?? 'atlas-export.csv').replace(/["\\\r\n]/g, '_') + '"');
  const stream = await streamObject(job.result_object_key);
  await pipeline(stream, res);
}));
