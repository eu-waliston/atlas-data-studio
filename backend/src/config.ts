import 'dotenv/config';

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProduction = nodeEnv === 'production';
const databaseUrl = process.env.DATABASE_URL ?? (isProduction ? '' : 'postgresql://atlas:atlas_dev_password@localhost:5433/atlas');
const jwtSecret = process.env.JWT_SECRET ?? (isProduction ? '' : 'development-only-secret-change-this-before-production-000000');
const cookieSecure = process.env.COOKIE_SECURE === 'true';

if (!databaseUrl) throw new Error('DATABASE_URL must be configured in production.');
if (jwtSecret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');
if (isProduction && !cookieSecure) throw new Error('COOKIE_SECURE=true is required in production (HTTPS).');

const maxUploadMb = Number(process.env.MAX_UPLOAD_MB ?? 20);
const maxDatasetRows = Number(process.env.MAX_DATASET_ROWS ?? 50000);
const maxAsyncUploadMb = Number(process.env.MAX_ASYNC_UPLOAD_MB ?? 512);
const maxAsyncDatasetRows = Number(process.env.MAX_ASYNC_DATASET_ROWS ?? 2000000);
if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 100) throw new Error('MAX_UPLOAD_MB must be between 1 and 100.');
if (!Number.isInteger(maxDatasetRows) || maxDatasetRows < 1 || maxDatasetRows > 500000) throw new Error('MAX_DATASET_ROWS must be between 1 and 500000.');
if (!Number.isFinite(maxAsyncUploadMb) || maxAsyncUploadMb < 1 || maxAsyncUploadMb > 2048) throw new Error('MAX_ASYNC_UPLOAD_MB must be between 1 and 2048.');
if (!Number.isInteger(maxAsyncDatasetRows) || maxAsyncDatasetRows < 1 || maxAsyncDatasetRows > 2000000) throw new Error('MAX_ASYNC_DATASET_ROWS must be between 1 and 2000000.');

const engineApiKey = process.env.ENGINE_API_KEY ?? (isProduction ? '' : 'atlas-engine-local-key-change-this-000000');
if (engineApiKey.length < 32) throw new Error('ENGINE_API_KEY must contain at least 32 characters.');
const databaseSslRootCert = process.env.DATABASE_SSL_ROOT_CERT ?? '';
const frontendOrigin = process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173';
if (isProduction && !frontendOrigin.startsWith('https://')) throw new Error('FRONTEND_ORIGIN must use HTTPS in production.');
const apiRateLimitMax = Number(process.env.API_RATE_LIMIT_MAX ?? 300);
if (!Number.isInteger(apiRateLimitMax) || apiRateLimitMax < 30 || apiRateLimitMax > 5000) {
  throw new Error('API_RATE_LIMIT_MAX must be between 30 and 5000.');
}
const mfaEncryptionKey = process.env.MFA_ENCRYPTION_KEY ?? (isProduction ? '' : '11'.repeat(32));
if (isProduction && !/^[a-f0-9]{64}$/i.test(mfaEncryptionKey)) {
  throw new Error('MFA_ENCRYPTION_KEY must be a 32-byte hexadecimal key in production.');
}
const oidcIssuer = process.env.OIDC_ISSUER ?? '';
const oidcClientId = process.env.OIDC_CLIENT_ID ?? '';
const oidcClientSecret = process.env.OIDC_CLIENT_SECRET ?? '';
const oidcRedirectUri = process.env.OIDC_REDIRECT_URI ?? '';
const oidcConfigured = Boolean(oidcIssuer && oidcClientId && oidcClientSecret && oidcRedirectUri);
const oidcPartial = [oidcIssuer, oidcClientId, oidcClientSecret, oidcRedirectUri].some(Boolean) && !oidcConfigured;
if (oidcPartial) throw new Error('OIDC requires OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_REDIRECT_URI.');
if (isProduction && oidcConfigured && (!oidcIssuer.startsWith('https://') || !oidcRedirectUri.startsWith('https://'))) {
  throw new Error('OIDC issuer and redirect URI must use HTTPS in production.');
}

export const config = {
  nodeEnv,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl,
  jwtSecret,
  cookieSecure,
  databaseSsl: process.env.DATABASE_SSL === 'true',
  databaseSslRootCert,
  apiRateLimitMax,
  mfaEncryptionKey,
  oidcEnabled: oidcConfigured,
  oidcIssuer,
  oidcClientId,
  oidcClientSecret,
  oidcRedirectUri,
  frontendOrigin,
  maxUploadBytes: maxUploadMb * 1024 * 1024,
  maxDatasetRows,
  maxAsyncUploadBytes: maxAsyncUploadMb * 1024 * 1024,
  maxAsyncDatasetRows,
  uploadDir: process.env.UPLOAD_DIR ?? './data/uploads',
  engineUrl: (process.env.ENGINE_URL ?? 'http://localhost:8080').replace(/\/+$/, ''),
  engineApiKey
};
