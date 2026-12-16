import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry
} from 'prom-client';
import type { Request, Response } from 'express';
import { pool, query } from './db.js';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'atlas_api_' });

export const httpRequests = new Counter({
  name: 'atlas_api_http_requests_total',
  help: 'Total HTTP requests handled by the Atlas API.',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [registry]
});

export const httpDuration = new Histogram({
  name: 'atlas_api_http_request_duration_seconds',
  help: 'HTTP request duration in seconds.',
  labelNames: ['method', 'route'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry]
});

export const queueDepth = new Gauge({
  name: 'atlas_api_jobs',
  help: 'Persisted job count by pipeline and status.',
  labelNames: ['pipeline', 'job_type', 'status'] as const,
  registers: [registry]
});

export const databasePool = new Gauge({
  name: 'atlas_api_database_pool_connections',
  help: 'Current PostgreSQL connection pool usage.',
  labelNames: ['state'] as const,
  registers: [registry]
});

export function observeRequest(req: Request, res: Response, startedAt: bigint) {
  const route = req.route?.path ? String(req.baseUrl || '') + String(req.route.path) : req.path;
  const seconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
  httpRequests.labels(req.method, route, String(res.statusCode)).inc();
  httpDuration.labels(req.method, route).observe(seconds);
}

export async function refreshOperationalMetrics() {
  try {
    queueDepth.reset();
    const jobs = await query<{ job_type: string; status: string; count: string }>(
      'SELECT job_type,status,COUNT(*)::text AS count FROM analytics_jobs GROUP BY job_type,status'
    );
    for (const row of jobs.rows) queueDepth.labels('analytics', row.job_type, row.status).set(Number(row.count));
    const ingestion = await query<{ status: string; count: string }>(
      'SELECT status,COUNT(*)::text AS count FROM ingestion_jobs GROUP BY status'
    );
    for (const row of ingestion.rows) queueDepth.labels('ingestion', 'csv', row.status).set(Number(row.count));
    databasePool.labels('total').set(pool.totalCount);
    databasePool.labels('idle').set(pool.idleCount);
    databasePool.labels('waiting').set(pool.waitingCount);
  } catch (error) {
    console.error('Failed to refresh Prometheus operational metrics:', error);
  }
}
