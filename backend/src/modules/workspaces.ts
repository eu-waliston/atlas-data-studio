import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { audit } from '../utils/audit.js';

export const workspaceRouter = Router();

workspaceRouter.get('/', asyncRoute(async (req: AuthRequest, res) => {
  const result = await query(
    `SELECT w.id,w.name,w.organization_id,m.role,w.created_at
     FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
     WHERE m.user_id=$1 ORDER BY w.created_at ASC`, [req.user!.id]
  );
  res.json({ workspaces: result.rows });
}));

workspaceRouter.post('/', asyncRoute(async (req: AuthRequest, res) => {
  const schema = z.object({ name: z.string().trim().min(2).max(120) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Nome do workspace deve ter entre 2 e 120 caracteres.');
  const membership = await query<{ organization_id: string }>(
    `SELECT w.organization_id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
     WHERE m.user_id=$1 AND m.role IN ('owner','admin') ORDER BY w.created_at ASC LIMIT 1`, [req.user!.id]
  );
  if (!membership.rows[0]) throw new HttpError(403, 'Somente administradores podem criar workspaces.');
  const created = await query(
    'INSERT INTO workspaces(organization_id,name,created_by) VALUES($1,$2,$3) RETURNING id,name,organization_id,created_at',
    [membership.rows[0].organization_id, parsed.data.name, req.user!.id]
  );
  await query('INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,$3)', [created.rows[0].id, req.user!.id, 'owner']);
  await audit({ workspaceId: created.rows[0].id, actorId: req.user!.id, action: 'workspace.create', entityType: 'workspace', entityId: created.rows[0].id, ip: req.ip });
  res.status(201).json({ workspace: created.rows[0] });
}));

workspaceRouter.get('/:workspaceId/members', asyncRoute(async (req: AuthRequest, res) => {
  await assertWorkspaceAccess(req.user!.id, String(req.params.workspaceId), 'admin');
  const result = await query(
    `SELECT u.id,u.full_name,u.email,m.role,m.created_at
     FROM workspace_members m JOIN users u ON u.id=m.user_id
     WHERE m.workspace_id=$1 ORDER BY m.created_at ASC`, [String(req.params.workspaceId)]
  );
  res.json({ members: result.rows });
}));

workspaceRouter.post('/:workspaceId/members', asyncRoute(async (req: AuthRequest, res) => {
  const actorRole = await assertWorkspaceAccess(req.user!.id, String(req.params.workspaceId), 'admin');
  const schema = z.object({ email: z.string().email(), role: z.enum(['admin','analyst','viewer']) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe um e-mail válido e um papel permitido.');
  const user = await query('SELECT id FROM users WHERE email=$1', [parsed.data.email.toLowerCase()]);
  if (!user.rows[0]) throw new HttpError(404, 'Usuário não encontrado. Ele precisa criar uma conta antes do convite.');
  const target = await query<{ role: string }>('SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [String(req.params.workspaceId), user.rows[0].id]);
  if (target.rows[0]?.role === 'owner') throw new HttpError(409, 'O proprietário do workspace não pode ser rebaixado por esta operação.');
  if (parsed.data.role === 'admin' && actorRole !== 'owner') throw new HttpError(403, 'Somente o proprietário pode conceder o papel de administrador.');
  if (user.rows[0].id === req.user!.id && parsed.data.role !== 'admin' && actorRole === 'admin') throw new HttpError(409, 'Você não pode remover sua própria administração.');
  await query(
    `INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,$3)
     ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=EXCLUDED.role`,
    [String(req.params.workspaceId), user.rows[0].id, parsed.data.role]
  );
  await audit({ workspaceId: String(req.params.workspaceId), actorId: req.user!.id, action: 'workspace.member.upsert', entityType: 'user', entityId: user.rows[0].id, metadata: { role: parsed.data.role }, ip: req.ip });
  res.status(200).json({ message: 'Membro adicionado ou atualizado.' });
}));
