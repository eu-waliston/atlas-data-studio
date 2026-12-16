import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { pool } from './db.js';
import { authenticate } from './middleware/auth.js';
import { authRouter } from './modules/auth.js';
import { workspaceRouter } from './modules/workspaces.js';
import { datasetRouter } from './modules/datasets.js';
import { ingestionRouter } from './modules/ingestion.js';
import { analyticsRouter } from './modules/analytics.js';
import { jobsRouter } from './modules/jobs.js';
import { dashboardRouter } from './modules/dashboards.js';
import { coreRouter } from './modules/core.js';
import { HttpError } from './utils/http.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: config.frontendOrigin, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'atlas-api', database: 'connected' });
  } catch {
    res.status(503).json({ status: 'error', service: 'atlas-api', database: 'unavailable' });
  }
});

app.use('/api/v1/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false }), authRouter);
app.use('/api/v1', authenticate);
app.use('/api/v1/workspaces', workspaceRouter);
app.use('/api/v1/datasets', datasetRouter);
app.use('/api/v1/ingestion', ingestionRouter);
app.use('/api/v1/queries', analyticsRouter);
app.use('/api/v1', jobsRouter);
app.use('/api/v1/dashboards', dashboardRouter);
app.use('/api/v1', coreRouter);

app.use((req, res) => res.status(404).json({
  error: { message: 'Rota não encontrada: ' + req.method + ' ' + req.path, code: 'NOT_FOUND' }
}));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof HttpError) return res.status(error.status).json({ error: { message: error.message, code: error.code } });
  if (error && typeof error === 'object' && 'code' in error && (error as any).code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: { message: 'Arquivo excede o limite máximo de upload configurado.', code: 'FILE_TOO_LARGE' } });
  }
  console.error(error);
  return res.status(500).json({ error: { message: 'Erro interno. Consulte os logs da API.', code: 'INTERNAL_ERROR' } });
});

const server = app.listen(config.port, () => console.log('Atlas API running on http://localhost:' + config.port));
const shutdown = async () => { server.close(); await pool.end(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
