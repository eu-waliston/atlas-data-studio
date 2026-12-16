import type { NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { query } from '../db.js';
import type { AuthRequest, WorkspaceRole } from '../types.js';
import { HttpError } from '../utils/http.js';

export function authenticate(req: AuthRequest, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.atlas_session;
    if (!token) throw new HttpError(401, 'Sessão não encontrada. Entre novamente.', 'UNAUTHENTICATED');
    const payload = jwt.verify(token, config.jwtSecret) as { sub: string; email: string; fullName: string };
    req.user = { id: payload.sub, email: payload.email, fullName: payload.fullName };
    next();
  } catch (error) {
    next(error instanceof HttpError ? error : new HttpError(401, 'Sessão inválida ou expirada.', 'UNAUTHENTICATED'));
  }
}

const rank: Record<WorkspaceRole, number> = { viewer: 0, analyst: 1, admin: 2, owner: 3 };
export async function assertWorkspaceAccess(userId: string, workspaceId: string, minimum: WorkspaceRole = 'viewer') {
  const result = await query<{ role: WorkspaceRole }>(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [workspaceId, userId]
  );
  const role = result.rows[0]?.role;
  if (!role) throw new HttpError(403, 'Você não tem acesso a este workspace.', 'FORBIDDEN');
  if (rank[role] < rank[minimum]) throw new HttpError(403, 'Seu perfil não permite executar esta ação.', 'INSUFFICIENT_ROLE');
  return role;
}
