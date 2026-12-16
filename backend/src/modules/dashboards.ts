import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { aggregateSchema, runAggregate } from './analytics.js';
import type { AuthRequest } from '../types.js';

export const dashboardRouter = Router();
const widgetSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().trim().min(2).max(100),
  chartType: z.enum(['bar','line','area','pie','kpi','table']).default('bar'),
  query: aggregateSchema.omit({ datasetId: true }).extend({ datasetId: z.string().uuid() })
});
const dashboardSchema = z.object({
  workspaceId: z.string().uuid(), name: z.string().trim().min(2).max(180),
  description: z.string().max(500).default(''), widgets: z.array(widgetSchema).min(1).max(8)
});

async function getDashboard(userId: string, dashboardId: string) {
  const result = await query<any>('SELECT * FROM dashboards WHERE id=$1', [dashboardId]);
  const dashboard = result.rows[0];
  if (!dashboard) throw new HttpError(404, 'Dashboard não encontrado.');
  await assertWorkspaceAccess(userId, dashboard.workspace_id, 'viewer');
  return dashboard;
}

dashboardRouter.get('/', asyncRoute(async (req: AuthRequest, res) => {
  const workspaceId = String(req.query.workspaceId ?? '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId é obrigatório.');
  await assertWorkspaceAccess(req.user!.id, workspaceId, 'viewer');
  const result = await query(
    `SELECT d.id,d.name,d.description,d.config,d.created_at,d.updated_at,u.full_name AS created_by_name
     FROM dashboards d JOIN users u ON u.id=d.created_by WHERE d.workspace_id=$1 ORDER BY d.updated_at DESC`, [workspaceId]
  );
  res.json({ dashboards: result.rows });
}));

dashboardRouter.post('/', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = dashboardSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Dados do dashboard inválidos.');
  await assertWorkspaceAccess(req.user!.id, parsed.data.workspaceId, 'analyst');
  for (const widget of parsed.data.widgets) {
    await runAggregate(req.user!.id, widget.query);
    const dataSet = await query<{ workspace_id: string }>('SELECT workspace_id FROM datasets WHERE id=$1', [widget.query.datasetId]);
    if (dataSet.rows[0]?.workspace_id !== parsed.data.workspaceId) throw new HttpError(400, 'Todos os widgets devem usar datasets do mesmo workspace.');
  }
  const config = { widgets: parsed.data.widgets };
  const created = await query(
    `INSERT INTO dashboards(workspace_id,name,description,config,created_by)
     VALUES($1,$2,$3,$4::jsonb,$5) RETURNING *`,
    [parsed.data.workspaceId, parsed.data.name, parsed.data.description, JSON.stringify(config), req.user!.id]
  );
  await audit({ workspaceId: parsed.data.workspaceId, actorId: req.user!.id, action: 'dashboard.create', entityType: 'dashboard', entityId: created.rows[0].id, ip: req.ip });
  res.status(201).json({ dashboard: created.rows[0] });
}));

dashboardRouter.get('/:dashboardId', asyncRoute(async (req: AuthRequest, res) => {
  const dashboard = await getDashboard(req.user!.id, String(req.params.dashboardId));
  const widgets = await Promise.all((dashboard.config?.widgets ?? []).map(async (widget: any) => {
    try { return { ...widget, result: await runAggregate(req.user!.id, widget.query) }; }
    catch (error) { return { ...widget, error: error instanceof Error ? error.message : 'Falha ao carregar visualização.' }; }
  }));
  res.json({ dashboard: { ...dashboard, config: { ...dashboard.config, widgets } } });
}));

dashboardRouter.put('/:dashboardId', asyncRoute(async (req: AuthRequest, res) => {
  const existing = await getDashboard(req.user!.id, String(req.params.dashboardId));
  await assertWorkspaceAccess(req.user!.id, existing.workspace_id, 'analyst');
  const parsed = z.object({ name: z.string().trim().min(2).max(180), description: z.string().max(500).default(''), widgets: z.array(widgetSchema).min(1).max(8) }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Dados do dashboard inválidos.');
  for (const widget of parsed.data.widgets) {
    const source = await query<{ workspace_id: string }>('SELECT workspace_id FROM datasets WHERE id=$1', [widget.query.datasetId]);
    if (source.rows[0]?.workspace_id !== existing.workspace_id) throw new HttpError(400, 'Widget referencia dataset de outro workspace.');
    await runAggregate(req.user!.id, widget.query);
  }
  const updated = await query(
    `UPDATE dashboards SET name=$2,description=$3,config=$4::jsonb,updated_at=NOW() WHERE id=$1 RETURNING *`,
    [existing.id, parsed.data.name, parsed.data.description, JSON.stringify({ widgets: parsed.data.widgets })]
  );
  await audit({ workspaceId: existing.workspace_id, actorId: req.user!.id, action: 'dashboard.update', entityType: 'dashboard', entityId: existing.id, ip: req.ip });
  res.json({ dashboard: updated.rows[0] });
}));

dashboardRouter.delete('/:dashboardId', asyncRoute(async (req: AuthRequest, res) => {
  const dashboard = await getDashboard(req.user!.id, String(req.params.dashboardId));
  await assertWorkspaceAccess(req.user!.id, dashboard.workspace_id, 'admin');
  await query('DELETE FROM dashboards WHERE id=$1', [dashboard.id]);
  await audit({ workspaceId: dashboard.workspace_id, actorId: req.user!.id, action: 'dashboard.delete', entityType: 'dashboard', entityId: dashboard.id, ip: req.ip });
  res.status(204).send();
}));
