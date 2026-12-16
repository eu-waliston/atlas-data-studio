import { mkdirSync, unlinkSync } from 'node:fs';
import { extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { audit } from '../utils/audit.js';

export const ingestionRouter = Router();

mkdirSync(config.uploadDir, { recursive: true });

const csvUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, config.uploadDir),
    filename: (_req, file, callback) => callback(null, randomUUID() + extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: config.maxAsyncUploadBytes, files: 1, fields: 5 },
  fileFilter: (_req, file, callback) => {
    const extension = extname(file.originalname).toLowerCase();
    if (!['.csv', '.txt'].includes(extension)) {
      return callback(new HttpError(415, 'A ingestão assíncrona aceita somente CSV ou TXT.'));
    }
    callback(null, true);
  }
});

function removeTemporaryFile(path: string | undefined) {
  if (!path) return;
  try { unlinkSync(path); } catch { /* A limpeza é best-effort. */ }
}

ingestionRouter.post('/jobs', csvUpload.single('file'), asyncRoute(async (req: AuthRequest, res) => {
  const file = req.file;
  if (!file) throw new HttpError(400, 'Selecione um arquivo CSV para importar.');

  let accepted = false;
  try {
    const parsed = z.object({
      workspaceId: z.string().uuid(),
      name: z.string().trim().max(180).optional()
    }).safeParse(req.body);

    if (!parsed.success) throw new HttpError(400, 'Workspace ou nome do dataset inválido.');
    await assertWorkspaceAccess(req.user!.id, parsed.data.workspaceId, 'analyst');

    const activeUsage = await query<{ active_jobs: string; queued_bytes: string }>(
      "SELECT COUNT(*)::text AS active_jobs, COALESCE(SUM(file_size),0)::text AS queued_bytes " +
      "FROM ingestion_jobs WHERE workspace_id=$1 AND status IN ('queued','processing')",
      [parsed.data.workspaceId]
    );
    if (Number(activeUsage.rows[0]?.active_jobs ?? 0) >= 5) {
      throw new HttpError(429, 'Este workspace já possui cinco importações em andamento. Aguarde uma delas terminar.');
    }
    if (Number(activeUsage.rows[0]?.queued_bytes ?? 0) + file.size > 1024 * 1024 * 1024) {
      throw new HttpError(429, 'O limite de 1 GB em arquivos aguardando processamento por workspace foi atingido.');
    }

    const fallbackName = file.originalname.replace(/\.[^.]+$/, '');
    const datasetName = (parsed.data.name || fallbackName).trim().slice(0, 180) || 'Novo dataset';
    const created = await query(
      'INSERT INTO ingestion_jobs (workspace_id,requested_by,dataset_name,original_filename,file_path,file_size,status) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7) ' +
      'RETURNING id,status,original_filename,processed_rows,total_rows,created_at',
      [parsed.data.workspaceId, req.user!.id, datasetName, file.originalname.slice(0, 255), file.path, file.size, 'queued']
    );

    accepted = true;
    const job = created.rows[0];
    await audit({
      workspaceId: parsed.data.workspaceId,
      actorId: req.user!.id,
      action: 'dataset.import.queued',
      entityType: 'ingestion_job',
      entityId: job.id,
      metadata: { filename: file.originalname, fileSize: file.size, datasetName },
      ip: req.ip
    }).catch((error) => console.error('Falha ao registrar auditoria do job', job.id, error));

    res.status(202).json({ job });
  } finally {
    if (!accepted) removeTemporaryFile(file.path);
  }
}));

ingestionRouter.get('/jobs/:jobId', asyncRoute(async (req: AuthRequest, res) => {
  const params = z.object({ jobId: z.string().uuid() }).safeParse(req.params);
  if (!params.success) throw new HttpError(400, 'Identificador de importação inválido.');

  const result = await query(
    'SELECT id,workspace_id,dataset_id,status,original_filename,processed_rows,total_rows,' +
    'error_message,attempts,created_at,started_at,finished_at ' +
    'FROM ingestion_jobs WHERE id=$1',
    [params.data.jobId]
  );
  const job = result.rows[0];
  if (!job) throw new HttpError(404, 'Importação não encontrada.', 'INGESTION_JOB_NOT_FOUND');
  await assertWorkspaceAccess(req.user!.id, job.workspace_id, 'viewer');
  res.json({ job });
}));