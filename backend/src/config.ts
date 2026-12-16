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
if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 100) {
  throw new Error('MAX_UPLOAD_MB must be between 1 and 100.');
}
if (!Number.isInteger(maxDatasetRows) || maxDatasetRows < 1 || maxDatasetRows > 500000) {
  throw new Error('MAX_DATASET_ROWS must be between 1 and 500000.');
}

export const config = {
  nodeEnv,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl,
  jwtSecret,
  cookieSecure,
  frontendOrigin: process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173',
  maxUploadBytes: maxUploadMb * 1024 * 1024,
  maxDatasetRows
};
