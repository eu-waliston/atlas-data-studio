import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { query, pool } from '../db.js';
import { config } from '../config.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { authenticate } from '../middleware/auth.js';
import type { AuthRequest } from '../types.js';
import { audit } from '../utils/audit.js';
import {
  createRecoveryCodes, decryptTotpSecret, encryptTotpSecret, generateTotpSecret,
  hashRecoveryCode, matchTotpStep
} from '../utils/totp.js';

export const authRouter = Router();
const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(255),
  password: z.string().min(10).max(128)
});
const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(128) });
const codeSchema = z.object({ code: z.string().trim().min(6).max(40) });

type AuthUser = { id: string; email: string; full_name: string };
type OidcDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
};
let oidcDiscoveryCache: OidcDiscovery | null = null;
let oidcJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function setSession(res: any, user: AuthUser) {
  const token = jwt.sign({ sub: user.id, email: user.email, fullName: user.full_name, typ: 'session' }, config.jwtSecret, { expiresIn: '12h' });
  res.cookie('atlas_session', token, {
    httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/', maxAge: 12 * 60 * 60 * 1000
  });
}

function clearMfaChallenge(res: any) {
  res.clearCookie('atlas_mfa_challenge', {
    httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/api/v1/auth/mfa'
  });
}

function setMfaChallenge(res: any, userId: string) {
  const token = jwt.sign({ sub: userId, typ: 'mfa_challenge' }, config.jwtSecret, { expiresIn: '5m' });
  res.cookie('atlas_mfa_challenge', token, {
    httpOnly: true, secure: config.cookieSecure, sameSite: 'strict',
    path: '/api/v1/auth/mfa', maxAge: 5 * 60 * 1000
  });
}

async function verifyAndConsumeMfaCode(user: { id: string; mfa_secret_encrypted: string | null }, code: string) {
  if (!user.mfa_secret_encrypted) return false;
  const secret = decryptTotpSecret(user.mfa_secret_encrypted, config.mfaEncryptionKey);
  const matchedStep = matchTotpStep(secret, code);
  const candidateHash = hashRecoveryCode(code);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query<{
      mfa_last_totp_step: string | number | null;
      mfa_recovery_code_hashes: string[];
    }>(
      'SELECT mfa_last_totp_step,mfa_recovery_code_hashes FROM users WHERE id=$1 FOR UPDATE',
      [user.id]
    );
    const account = current.rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return false;
    }

    if (matchedStep !== null) {
      const lastUsedStep = account.mfa_last_totp_step === null ? -1 : Number(account.mfa_last_totp_step);
      if (matchedStep <= lastUsedStep) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('UPDATE users SET mfa_last_totp_step=$2 WHERE id=$1', [user.id, matchedStep]);
      await client.query(
        "INSERT INTO security_audit_events(user_id,event_type,metadata) VALUES($1,'mfa.totp.used',$2::jsonb)",
        [user.id, JSON.stringify({ timeStep: matchedStep })]
      );
      await client.query('COMMIT');
      return true;
    }

    const hashes = account.mfa_recovery_code_hashes ?? [];
    const index = hashes.findIndex((hash) => {
      const a = Buffer.from(String(hash));
      const b = Buffer.from(candidateHash);
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (index < 0) {
      await client.query('ROLLBACK');
      return false;
    }
    hashes.splice(index, 1);
    await client.query('UPDATE users SET mfa_recovery_code_hashes=$2::jsonb WHERE id=$1', [user.id, JSON.stringify(hashes)]);
    await client.query(
      "INSERT INTO security_audit_events(user_id,event_type,metadata) VALUES($1,'mfa.recovery_code.used',$2::jsonb)",
      [user.id, JSON.stringify({ remainingCodes: hashes.length })]
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function createSignedOidcState(value: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
  const signature = createHmac('sha256', config.jwtSecret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifySignedOidcState(value: string) {
  const [payload, signature] = value.split('.');
  if (!payload || !signature) throw new Error('Invalid OIDC state cookie');
  const expected = createHmac('sha256', config.jwtSecret).update(payload).digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new Error('Invalid OIDC state signature');
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    state: string; nonce: string; verifier: string; createdAt: number;
  };
  if (!parsed.createdAt || Date.now() - parsed.createdAt > 5 * 60 * 1000) throw new Error('OIDC state expired');
  return parsed;
}

async function getOidcDiscovery(): Promise<OidcDiscovery> {
  if (!config.oidcEnabled) throw new HttpError(404, 'SSO OIDC não está configurado.');
  if (oidcDiscoveryCache) return oidcDiscoveryCache;
  const discoveryUrl = config.oidcIssuer.replace(/\/+$/, '') + '/.well-known/openid-configuration';
  const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Não foi possível descobrir o provedor OIDC.');
  const discovery = await response.json() as OidcDiscovery;
  if (
    discovery.issuer !== config.oidcIssuer ||
    !discovery.authorization_endpoint?.startsWith('https://') ||
    !discovery.token_endpoint?.startsWith('https://') ||
    !discovery.jwks_uri?.startsWith('https://')
  ) throw new Error('Metadados OIDC inválidos ou sem HTTPS.');
  oidcDiscoveryCache = discovery;
  oidcJwks = createRemoteJWKSet(new URL(discovery.jwks_uri));
  return discovery;
}

async function provisionOidcUser(issuer: string, subject: string, email: string, fullName: string) {
  const linked = await query<AuthUser>(
    'SELECT u.id,u.email,u.full_name FROM user_identities i JOIN users u ON u.id=i.user_id WHERE i.issuer=$1 AND i.subject=$2',
    [issuer, subject]
  );
  if (linked.rows[0]) return linked.rows[0];

  const normalizedEmail = email.toLowerCase();
  const existing = await query<AuthUser>('SELECT id,email,full_name FROM users WHERE email=$1', [normalizedEmail]);
  if (existing.rows[0]) {
    await query('INSERT INTO user_identities(user_id,issuer,subject,email) VALUES($1,$2,$3,$4)', [
      existing.rows[0].id, issuer, subject, normalizedEmail
    ]);
    return existing.rows[0];
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const passwordHash = await bcrypt.hash(randomBytes(48).toString('base64url'), 12);
    const created = await client.query<AuthUser>(
      'INSERT INTO users(full_name,email,password_hash) VALUES($1,$2,$3) RETURNING id,email,full_name',
      [fullName.slice(0, 120) || normalizedEmail, normalizedEmail, passwordHash]
    );
    const user = created.rows[0];
    const organization = await client.query(
      'INSERT INTO organizations(name,created_by) VALUES($1,$2) RETURNING id',
      ['Organização de ' + user.full_name, user.id]
    );
    const workspace = await client.query(
      'INSERT INTO workspaces(organization_id,name,created_by) VALUES($1,$2,$3) RETURNING id',
      [organization.rows[0].id, 'Meu workspace', user.id]
    );
    await client.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')", [workspace.rows[0].id, user.id]);
    await client.query('INSERT INTO user_identities(user_id,issuer,subject,email) VALUES($1,$2,$3,$4)', [
      user.id, issuer, subject, normalizedEmail
    ]);
    await client.query('COMMIT');
    return user;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

authRouter.get('/oidc/status', (_req, res) => res.json({ enabled: config.oidcEnabled }));

authRouter.get('/oidc/start', asyncRoute(async (_req, res) => {
  const discovery = await getOidcDiscovery();
  const state = randomBytes(24).toString('base64url');
  const nonce = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  res.cookie('atlas_oidc_state', createSignedOidcState({ state, nonce, verifier, createdAt: Date.now() }), {
    httpOnly: true, secure: config.cookieSecure, sameSite: 'lax',
    path: '/api/v1/auth/oidc', maxAge: 5 * 60 * 1000
  });
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('client_id', config.oidcClientId);
  url.searchParams.set('redirect_uri', config.oidcRedirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  res.redirect(url.toString());
}));

authRouter.get('/oidc/callback', asyncRoute(async (req, res) => {
  const fail = (reason: string) => {
    res.clearCookie('atlas_oidc_state', {
      httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: '/api/v1/auth/oidc'
    });
    res.redirect(config.frontendOrigin + '/login?oidc_error=' + encodeURIComponent(reason));
  };
  try {
    const code = String(req.query.code ?? '');
    const state = String(req.query.state ?? '');
    const stateCookie = String(req.cookies?.atlas_oidc_state ?? '');
    if (!code || !state || !stateCookie) throw new Error('Retorno OIDC incompleto.');
    const stored = verifySignedOidcState(stateCookie);
    if (stored.state !== state) throw new Error('Estado OIDC não confere.');

    const discovery = await getOidcDiscovery();
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.oidcRedirectUri,
      code_verifier: stored.verifier,
      client_id: config.oidcClientId
    });
    const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
    if (!discovery.token_endpoint_auth_methods_supported?.includes('client_secret_post')) {
      headers.set('authorization', 'Basic ' + Buffer.from(config.oidcClientId + ':' + config.oidcClientSecret).toString('base64'));
    } else {
      form.set('client_secret', config.oidcClientSecret);
    }
    const tokenResponse = await fetch(discovery.token_endpoint, {
      method: 'POST', headers, body: form, signal: AbortSignal.timeout(10000)
    });
    if (!tokenResponse.ok) throw new Error('O provedor OIDC recusou a troca do código.');
    const tokens = await tokenResponse.json() as { id_token?: string };
    if (!tokens.id_token || !oidcJwks) throw new Error('O provedor OIDC não retornou um ID token válido.');
    const verified = await jwtVerify(tokens.id_token, oidcJwks, {
      issuer: config.oidcIssuer, audience: config.oidcClientId, algorithms: ['RS256', 'ES256']
    });
    const claims = verified.payload as Record<string, unknown>;
    if (claims.nonce !== stored.nonce) throw new Error('Nonce OIDC inválido.');
    if (claims.email_verified !== true || typeof claims.email !== 'string' || typeof claims.sub !== 'string') {
      throw new Error('O provedor deve confirmar o e-mail do usuário.');
    }
    const user = await provisionOidcUser(
      config.oidcIssuer, claims.sub, claims.email,
      typeof claims.name === 'string' ? claims.name : claims.email
    );
    const security = await query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM users WHERE id=$1', [user.id]);
    if (security.rows[0]?.mfa_enabled) setMfaChallenge(res, user.id);
    else setSession(res, user);
    await query(
      "INSERT INTO security_audit_events(user_id,event_type,metadata) VALUES($1,'auth.oidc.login',$2::jsonb)",
      [user.id, JSON.stringify({ issuer: config.oidcIssuer })]
    );
    res.clearCookie('atlas_oidc_state', {
      httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: '/api/v1/auth/oidc'
    });
    res.redirect(config.frontendOrigin + (security.rows[0]?.mfa_enabled ? '/login?mfa=required' : '/'));
  } catch (error) {
    console.error('OIDC callback rejected:', error instanceof Error ? error.message : 'unknown error');
    fail('sso_failed');
  }
}));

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
      'INSERT INTO organizations(name,created_by) VALUES($1,$2) RETURNING id', ['Organização de ' + fullName, user.id]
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
  const result = await query<AuthUser & { password_hash: string }>(
    'SELECT id,full_name,email,password_hash FROM users WHERE email=$1',
    [parsed.data.email.toLowerCase()]
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    throw new HttpError(401, 'E-mail ou senha incorretos.', 'INVALID_CREDENTIALS');
  }
  const mfa = await query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM users WHERE id=$1', [user.id]);
  if (mfa.rows[0]?.mfa_enabled) {
    setMfaChallenge(res, user.id);
    return res.json({ mfaRequired: true });
  }
  setSession(res, user);
  await audit({ actorId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, ip: req.ip });
  res.json({ user: { id: user.id, fullName: user.full_name, email: user.email } });
}));

authRouter.post('/mfa/verify', asyncRoute(async (req, res) => {
  const parsed = codeSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe o código de autenticação.');
  let challenge: { sub: string; typ: string };
  try {
    challenge = jwt.verify(String(req.cookies?.atlas_mfa_challenge ?? ''), config.jwtSecret) as typeof challenge;
  } catch {
    clearMfaChallenge(res);
    throw new HttpError(401, 'O desafio MFA expirou. Entre novamente.', 'MFA_CHALLENGE_EXPIRED');
  }
  if (challenge.typ !== 'mfa_challenge' || !challenge.sub) {
    clearMfaChallenge(res);
    throw new HttpError(401, 'Desafio MFA inválido.', 'MFA_CHALLENGE_INVALID');
  }
  const result = await query<AuthUser & { mfa_enabled: boolean; mfa_secret_encrypted: string | null }>(
    'SELECT id,email,full_name,mfa_enabled,mfa_secret_encrypted FROM users WHERE id=$1', [challenge.sub]
  );
  const user = result.rows[0];
  if (!user?.mfa_enabled || !(await verifyAndConsumeMfaCode(user, parsed.data.code))) {
    throw new HttpError(401, 'Código MFA inválido ou já utilizado.', 'INVALID_MFA_CODE');
  }
  clearMfaChallenge(res);
  setSession(res, user);
  await query(
    "INSERT INTO security_audit_events(user_id,event_type,ip_address) VALUES($1,'auth.mfa.verified',$2)",
    [user.id, req.ip ?? null]
  );
  await audit({ actorId: user.id, action: 'auth.mfa.login', entityType: 'user', entityId: user.id, ip: req.ip });
  res.json({ user: { id: user.id, fullName: user.full_name, email: user.email } });
}));

authRouter.get('/mfa/status', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const result = await query<{ mfa_enabled: boolean; mfa_secret_encrypted: string | null; code_count: number }>(
    'SELECT mfa_enabled,mfa_secret_encrypted,jsonb_array_length(mfa_recovery_code_hashes) AS code_count FROM users WHERE id=$1',
    [req.user!.id]
  );
  const account = result.rows[0];
  res.json({
    enabled: Boolean(account?.mfa_enabled),
    pendingSetup: Boolean(account?.mfa_secret_encrypted) && !account?.mfa_enabled,
    recoveryCodesRemaining: Number(account?.code_count ?? 0)
  });
}));

authRouter.post('/mfa/setup', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const current = await query<{ mfa_enabled: boolean }>('SELECT mfa_enabled FROM users WHERE id=$1', [req.user!.id]);
  if (current.rows[0]?.mfa_enabled) throw new HttpError(409, 'Desative a MFA atual antes de iniciar uma nova configuração.');
  const secret = generateTotpSecret();
  await query('UPDATE users SET mfa_secret_encrypted=$2 WHERE id=$1', [
    req.user!.id, encryptTotpSecret(secret, config.mfaEncryptionKey)
  ]);
  res.json({
    secret,
    issuer: 'Atlas Data Studio',
    account: req.user!.email,
    otpauthUrl: 'otpauth://totp/' + encodeURIComponent('Atlas Data Studio:' + req.user!.email) +
      '?secret=' + secret + '&issuer=' + encodeURIComponent('Atlas Data Studio') + '&algorithm=SHA1&digits=6&period=30'
  });
}));

authRouter.post('/mfa/enable', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const parsed = codeSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe o código do aplicativo autenticador.');
  const current = await query<{ mfa_secret_encrypted: string | null; mfa_enabled: boolean }>(
    'SELECT mfa_secret_encrypted,mfa_enabled FROM users WHERE id=$1', [req.user!.id]
  );
  const account = current.rows[0];
  if (!account?.mfa_secret_encrypted || account.mfa_enabled) throw new HttpError(409, 'Inicie a configuração MFA antes de ativá-la.');
  const secret = decryptTotpSecret(account.mfa_secret_encrypted, config.mfaEncryptionKey);
  const matchedStep = matchTotpStep(secret, parsed.data.code);
  if (matchedStep === null) throw new HttpError(400, 'Código MFA incorreto.');
  const recoveryCodes = createRecoveryCodes();
  await query(
    'UPDATE users SET mfa_enabled=TRUE,mfa_last_totp_step=$2,mfa_recovery_code_hashes=$3::jsonb WHERE id=$1',
    [req.user!.id, matchedStep, JSON.stringify(recoveryCodes.map(hashRecoveryCode))]
  );
  await query(
    "INSERT INTO security_audit_events(user_id,event_type,ip_address) VALUES($1,'mfa.enabled',$2)",
    [req.user!.id, req.ip ?? null]
  );
  res.json({ enabled: true, recoveryCodes });
}));

authRouter.post('/mfa/disable', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const parsed = codeSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe um código TOTP ou de recuperação.');
  const current = await query<{ mfa_enabled: boolean; mfa_secret_encrypted: string | null }>(
    'SELECT mfa_enabled,mfa_secret_encrypted FROM users WHERE id=$1', [req.user!.id]
  );
  const account = current.rows[0];
  if (!account?.mfa_enabled || !account.mfa_secret_encrypted) throw new HttpError(409, 'MFA não está ativa.');
  if (!(await verifyAndConsumeMfaCode({ id: req.user!.id, mfa_secret_encrypted: account.mfa_secret_encrypted }, parsed.data.code))) {
    throw new HttpError(401, 'Código MFA inválido.', 'INVALID_MFA_CODE');
  }
  await query(
    'UPDATE users SET mfa_enabled=FALSE,mfa_secret_encrypted=NULL,mfa_last_totp_step=NULL,mfa_recovery_code_hashes=$2::jsonb WHERE id=$1',
    [req.user!.id, '[]']
  );
  await query(
    "INSERT INTO security_audit_events(user_id,event_type,ip_address) VALUES($1,'mfa.disabled',$2)",
    [req.user!.id, req.ip ?? null]
  );
  res.json({ enabled: false });
}));

authRouter.get('/privacy/export', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const user = await query('SELECT id,full_name,email,created_at,mfa_enabled FROM users WHERE id=$1', [req.user!.id]);
  const [workspaces, datasets, dashboards, auditEvents, requests] = await Promise.all([
    query(
      'SELECT w.id,w.name,m.role,m.created_at AS joined_at FROM workspace_members m ' +
      'JOIN workspaces w ON w.id=m.workspace_id WHERE m.user_id=$1 ORDER BY w.created_at',
      [req.user!.id]
    ),
    query(
      'SELECT id,workspace_id,name,original_filename,file_type,row_count,column_count,created_at ' +
      'FROM datasets WHERE created_by=$1 ORDER BY created_at',
      [req.user!.id]
    ),
    query(
      'SELECT id,workspace_id,name,description,created_at FROM dashboards WHERE created_by=$1 ORDER BY created_at',
      [req.user!.id]
    ),
    query(
      'SELECT action,entity_type,entity_id,metadata,created_at FROM audit_events WHERE actor_id=$1 ORDER BY created_at DESC LIMIT 10000',
      [req.user!.id]
    ),
    query(
      'SELECT id,request_type,details,status,created_at,updated_at FROM privacy_requests WHERE user_id=$1 ORDER BY created_at DESC',
      [req.user!.id]
    )
  ]);
  res.setHeader('Content-Disposition', 'attachment; filename="atlas-personal-data-export.json"');
  res.json({
    exportedAt: new Date().toISOString(),
    note: 'Exportação de dados associados à conta; dados empresariais de outros membros do workspace não são incluídos.',
    user: user.rows[0], workspaces: workspaces.rows, createdDatasets: datasets.rows,
    createdDashboards: dashboards.rows, auditEvents: auditEvents.rows, privacyRequests: requests.rows
  });
}));

authRouter.get('/privacy/requests', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const result = await query(
    'SELECT id,request_type,details,status,created_at,updated_at,resolved_at,resolution_note ' +
    'FROM privacy_requests WHERE user_id=$1 ORDER BY created_at DESC',
    [req.user!.id]
  );
  res.json({ requests: result.rows });
}));

authRouter.post('/privacy/requests', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const parsed = z.object({
    type: z.enum(['access','rectification','deletion','portability','objection']),
    details: z.string().trim().max(2000).default('')
  }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Tipo ou detalhes da solicitação inválidos.');
  const result = await query(
    'INSERT INTO privacy_requests(user_id,request_type,details) VALUES($1,$2,$3) RETURNING id,request_type,status,created_at',
    [req.user!.id, parsed.data.type, parsed.data.details]
  );
  await query(
    "INSERT INTO security_audit_events(user_id,event_type,metadata,ip_address) VALUES($1,'privacy.request.created',$2::jsonb,$3)",
    [req.user!.id, JSON.stringify({ requestType: parsed.data.type }), req.ip ?? null]
  );
  res.status(202).json({ request: result.rows[0] });
}));

authRouter.post('/logout', (_req, res) => {
  res.clearCookie('atlas_session', { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/' });
  clearMfaChallenge(res);
  res.status(204).send();
});

authRouter.get('/me', authenticate, asyncRoute(async (req: AuthRequest, res) => {
  res.json({ user: req.user });
}));
