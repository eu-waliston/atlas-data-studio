import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { query, pool } from '../db.js';
import { config } from '../config.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { authenticate } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { audit } from '../utils/audit.js';

export const authRouter = Router();
const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(255),
  password: z.string().min(10).max(128)
});
const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) });

function setSession(res: any, user: { id: string; email: string; full_name: string }) {
  const token = jwt.sign({ sub: user.id, email: user.email, fullName: user.full_name }, config.jwtSecret, { expiresIn: '12h' });
  res.cookie('atlas_session', token, {
    httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/', maxAge: 12 * 60 * 60 * 1000
  });
}

authRouter.post('/register', asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Dados inválidos.');
  const { fullName, email, password } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  const existing = await query('SELECT id FROM users WHERE email = $1', [normalizedEmail]);
  if (existing.rowCount) throw new HttpError(409, 'Este e-mail já está cadastrado.', 'EMAIL_EXISTS');
  const passwordHash = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      'INSERT INTO users(full_name,email,password_hash) VALUES($1,$2,$3) RETURNING id,full_name,email',
      [fullName, normalizedEmail, passwordHash]
    );
    const user = userResult.rows[0];
    const orgResult = await client.query(
      'INSERT INTO organizations(name,created_by) VALUES($1,$2) RETURNING id', [`Organização de ${fullName}`, user.id]
    );
    const wsResult = await client.query(
      'INSERT INTO workspaces(organization_id,name,created_by) VALUES($1,$2,$3) RETURNING id',
      [orgResult.rows[0].id, 'Meu workspace', user.id]
    );
    await client.query('INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,$3)', [wsResult.rows[0].id, user.id, 'owner']);
    await client.query('COMMIT');
    setSession(res, user);
    await audit({ workspaceId: wsResult.rows[0].id, actorId: user.id, action: 'auth.register', entityType: 'user', entityId: user.id, ip: req.ip });
    res.status(201).json({ user: { id: user.id, fullName: user.full_name, email: user.email } });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

authRouter.post('/login', asyncRoute(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe e-mail e senha válidos.');
  const result = await query<{ id: string; full_name: string; email: string; password_hash: string }>(
    'SELECT id,full_name,email,password_hash FROM users WHERE email = $1', [parsed.data.email.toLowerCase()]
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    throw new HttpError(401, 'E-mail ou senha incorretos.', 'INVALID_CREDENTIALS');
  }
  setSession(res, user);
  await audit({ actorId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, ip: req.ip });
  res.json({ user: { id: user.id, fullName: user.full_name, email: user.email } });
}));

authRouter.post('/logout', (_req, res) => {
  res.clearCookie('atlas_session', { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/' });
  res.status(204).send();
});

authRouter.get('/me', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  res.json({ user: req.user });
}));
