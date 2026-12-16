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
const duckdbThreads = Number(process.env.DUCKDB_THREADS ?? 4);

if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 100) throw new Error('MAX_UPLOAD_MB must be between 1 and 100.');
if (!Number.isInteger(maxDatasetRows) || maxDatasetRows < 1 || maxDatasetRows > 500000) throw new Error('MAX_DATASET_ROWS must be between 1 and 500000.');
if (!Number.isFinite(maxAsyncUploadMb) || maxAsyncUploadMb < 1 || maxAsyncUploadMb > 2048) throw new Error('MAX_ASYNC_UPLOAD_MB must be between 1 and 2048.');
if (!Number.isInteger(maxAsyncDatasetRows) || maxAsyncDatasetRows < 1 || maxAsyncDatasetRows > 2000000) throw new Error('MAX_ASYNC_DATASET_ROWS must be between 1 and 2000000.');
if (!Number.isInteger(duckdbThreads) || duckdbThreads < 1 || duckdbThreads > 16) throw new Error('DUCKDB_THREADS must be between 1 and 16.');

export const config = {
  nodeEnv,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl,
  jwtSecret,
  cookieSecure,
  frontendOrigin: process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173',
  maxUploadBytes: maxUploadMb * 1024 * 1024,
  maxDatasetRows,
  maxAsyncUploadBytes: maxAsyncUploadMb * 1024 * 1024,
  maxAsyncDatasetRows,
  uploadDir: process.env.UPLOAD_DIR ?? './data/uploads',
  s3Endpoint: process.env.S3_ENDPOINT ?? 'http://minio:9000',
  s3Region: process.env.S3_REGION ?? 'us-east-1',
  s3Bucket: process.env.S3_BUCKET ?? 'atlas-data',
  s3AccessKey: process.env.S3_ACCESS_KEY ?? 'atlas_minio',
  s3SecretKey: process.env.S3_SECRET_KEY ?? 'atlas_minio_secret_change_me',
  duckdbThreads,
  duckdbMemoryLimit: process.env.DUCKDB_MEMORY_LIMIT ?? '2GB',
  duckdbTempDir: process.env.DUCKDB_TEMP_DIR ?? '/tmp/atlas-duckdb'
};
