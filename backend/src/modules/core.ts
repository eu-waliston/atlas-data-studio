import { Router } from 'express';
import { query } from '../db.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';

export const coreRouter = Router();

coreRouter.get('/overview', asyncRoute(async (req: AuthRequest, res) => {
  const workspaceId = String(req.query.workspaceId ?? '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId é obrigatório.');
  await assertWorkspaceAccess(req.user!.id, workspaceId, 'viewer');
  const [datasets, dashboards, rows, activity] = await Promise.all([
    query<{ count: string }>('SELECT COUNT(*)::text AS count FROM datasets WHERE workspace_id=$1', [workspaceId]),
    query<{ count: string }>('SELECT COUNT(*)::text AS count FROM dashboards WHERE workspace_id=$1', [workspaceId]),
    query<{ total: string }>('SELECT COALESCE(SUM(row_count),0)::text AS total FROM datasets WHERE workspace_id=$1', [workspaceId]),
    query(
      `SELECT a.id,a.action,a.entity_type,a.entity_id,a.metadata,a.created_at,u.full_name AS actor_name
       FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id
       WHERE a.workspace_id=$1 ORDER BY a.created_at DESC LIMIT 8`, [workspaceId]
    )
  ]);
  res.json({
    metrics: { datasets: Number(datasets.rows[0].count), dashboards: Number(dashboards.rows[0].count), rows: Number(rows.rows[0].total) },
    activity: activity.rows
  });
}));

coreRouter.get('/audit', asyncRoute(async (req: AuthRequest, res) => {
  const workspaceId = String(req.query.workspaceId ?? '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId é obrigatório.');
  await assertWorkspaceAccess(req.user!.id, workspaceId, 'admin');
  const page = Math.max(1, Number(req.query.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 50)));
  const result = await query(
    `SELECT a.id,a.action,a.entity_type,a.entity_id,a.metadata,a.ip_address,a.created_at,u.full_name AS actor_name,u.email AS actor_email
     FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id
     WHERE a.workspace_id=$1 ORDER BY a.created_at DESC LIMIT $2 OFFSET $3`,
    [workspaceId, pageSize, (page - 1) * pageSize]
  );
  res.json({ events: result.rows, page, pageSize });
}));
