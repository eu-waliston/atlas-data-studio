import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { config } from '../config.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { audit } from '../utils/audit.js';

export const jobsRouter = Router();

const operationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rename'), from: z.string().min(1), to: z.string().min(1).max(80) }),
  z.object({ type: z.literal('drop'), column: z.string().min(1) }),
  z.object({ type: z.literal('trim'), column: z.string().min(1) }),
  z.object({ type: z.literal('fill'), column: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) })
]);

jobsRouter.post('/datasets/:datasetId/jobs', asyncRoute(async (req: AuthRequest, res) => {
  const datasetId = String(req.params.datasetId);
  const datasetResult = await query<any>('SELECT id,workspace_id,current_version,name FROM datasets WHERE id=$1', [datasetId]);
  const dataset = datasetResult.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.');
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'analyst');

  const parsed = z.discriminatedUnion('type', [
    z.object({ type: z.literal('export'), format: z.literal('csv').default('csv') }),
    z.object({ type: z.literal('transform'), operations: z.array(operationSchema).min(1).max(20) })
  ]).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Configuração de job inválida.');

  const version = Number(dataset.current_version);
  const queuedCount = await query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM analytics_jobs WHERE workspace_id=$1 AND status IN ('queued','processing')",
    [dataset.workspace_id]
  );
  if (Number(queuedCount.rows[0]?.count ?? 0) >= 25) {
    throw new HttpError(429, 'O workspace atingiu o limite de 25 jobs ativos. Aguarde a conclusão de tarefas existentes.');
  }
  const asset = await query(
    'SELECT 1 FROM dataset_assets WHERE dataset_id=$1 AND version_number=$2',
    [dataset.id, version]
  );
  if (!asset.rowCount) {
    await query(
      "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) " +
      "VALUES($1,$2,$3,'materialize','queued',$4::jsonb) ON CONFLICT DO NOTHING",
      [dataset.workspace_id, req.user!.id, dataset.id, JSON.stringify({ version })]
    );
  }

  const created = await query(
    'INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) ' +
    'VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id,job_type,status,created_at',
    [dataset.workspace_id, req.user!.id, dataset.id, parsed.data.type, 'queued', JSON.stringify({ ...parsed.data, sourceVersion: version })]
  );
  const job = created.rows[0];
  await audit({
    workspaceId: dataset.workspace_id,
    actorId: req.user!.id,
    action: parsed.data.type === 'export' ? 'dataset.export.queued' : 'dataset.transform.queued',
    entityType: 'analytics_job',
    entityId: job.id,
    metadata: { datasetId: dataset.id, version, type: parsed.data.type },
    ip: req.ip
  });
  res.status(202).json({ job, message: 'Job adicionado à fila de processamento.' });
}));

jobsRouter.get('/jobs/:jobId', asyncRoute(async (req: AuthRequest, res) => {
  const jobId = String(req.params.jobId);
  const result = await query(
    'SELECT id,workspace_id,dataset_id,job_type,status,payload,result,error_message,attempts,created_at,started_at,finished_at ' +
    'FROM analytics_jobs WHERE id=$1',
    [jobId]
  );
  const job = result.rows[0];
  if (!job) throw new HttpError(404, 'Job não encontrado.');
  await assertWorkspaceAccess(req.user!.id, job.workspace_id, 'viewer');
  res.json({ job });
}));

jobsRouter.get('/jobs/:jobId/download', asyncRoute(async (req: AuthRequest, res) => {
  const jobId = String(req.params.jobId);
  const result = await query<any>(
    'SELECT id,workspace_id,status,job_type,result FROM analytics_jobs WHERE id=$1',
    [jobId]
  );
  const job = result.rows[0];
  if (!job) throw new HttpError(404, 'Job não encontrado.');
  await assertWorkspaceAccess(req.user!.id, job.workspace_id, 'analyst');
  if (job.job_type !== 'export' || job.status !== 'completed' || !job.result?.objectKey) {
    throw new HttpError(409, 'O arquivo ainda não está disponível para download.');
  }

  let response: Response;
  try {
    response = await fetch(config.engineUrl + '/internal/jobs/' + jobId + '/download', {
      headers: { 'x-atlas-engine-key': config.engineApiKey },
      signal: AbortSignal.timeout(120_000)
    });
  } catch {
    throw new HttpError(503, 'Engine analítico indisponível para recuperar a exportação.');
  }
  if (!response.ok || !response.body) throw new HttpError(502, 'Não foi possível recuperar o arquivo exportado.');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="atlas-export-' + jobId + '.csv"');
  const { Readable } = await import('node:stream');
  Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(res);
}));

jobsRouter.post('/benchmarks', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = z.object({ workspaceId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'workspaceId inválido.');
  await assertWorkspaceAccess(req.user!.id, parsed.data.workspaceId, 'admin');
  const activeBenchmarks = await query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM analytics_jobs WHERE workspace_id=$1 AND job_type='benchmark' AND status IN ('queued','processing')",
    [parsed.data.workspaceId]
  );
  if (Number(activeBenchmarks.rows[0]?.count ?? 0) >= 1) {
    throw new HttpError(429, 'Já existe um benchmark ativo neste workspace.');
  }
  const created = await query(
    "INSERT INTO analytics_jobs(workspace_id,requested_by,job_type,status,payload) " +
    "VALUES($1,$2,'benchmark','queued',$3::jsonb) RETURNING id,job_type,status,created_at",
    [parsed.data.workspaceId, req.user!.id, JSON.stringify({ sizes: [100000, 500000, 1000000, 2000000] })]
  );
  res.status(202).json({
    job: created.rows[0],
    message: 'Benchmark sintético em fila. Ele consome CPU, memória e disco do serviço analítico.'
  });
}));
