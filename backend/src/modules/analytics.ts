import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { config } from '../config.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import type { AuthRequest, DatasetColumn } from '../types.js';
import type { DataRow } from '../utils/data.js';

export const analyticsRouter = Router();

const filterSchema = z.object({
  column: z.string().min(1),
  operator: z.enum(['eq','neq','contains','gt','gte','lt','lte','isEmpty','notEmpty']),
  value: z.union([z.string(), z.number(), z.boolean()]).optional()
});
export const aggregateSchema = z.object({
  datasetId: z.string().uuid(),
  groupBy: z.string().optional().nullable(),
  measure: z.string().optional().nullable(),
  aggregation: z.enum(['count','sum','avg','min','max']).default('count'),
  filters: z.array(filterSchema).max(20).default([]),
  limit: z.number().int().min(1).max(100).default(20)
});

function matches(row: DataRow, filter: z.infer<typeof filterSchema>) {
  const actual = row[filter.column];
  const expected = filter.value;
  if (filter.operator === 'isEmpty') return actual === null || actual === undefined || actual === '';
  if (filter.operator === 'notEmpty') return actual !== null && actual !== undefined && actual !== '';
  if (filter.operator === 'contains') return String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
  if (filter.operator === 'eq') return String(actual ?? '') === String(expected ?? '');
  if (filter.operator === 'neq') return String(actual ?? '') !== String(expected ?? '');
  const a = Number(actual); const b = Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (filter.operator === 'gt') return a > b;
  if (filter.operator === 'gte') return a >= b;
  if (filter.operator === 'lt') return a < b;
  return a <= b;
}

async function queueMaterialization(dataset: { id: string; workspace_id: string; current_version: number }, userId: string) {
  await query(
    "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) " +
    "VALUES($1,$2,$3,'materialize','queued',$4::jsonb) ON CONFLICT DO NOTHING",
    [dataset.workspace_id, userId, dataset.id, JSON.stringify({ version: Number(dataset.current_version) })]
  );
}

async function enginePost(path: string, body: unknown) {
  let response: Response;
  try {
    response = await fetch(config.engineUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atlas-engine-key': config.engineApiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000)
    });
  } catch {
    throw new HttpError(503, 'Engine analítico indisponível. Verifique o serviço atlas-engine.');
  }
  const payload = await response.json().catch(() => ({})) as { detail?: string };
  if (!response.ok) {
    throw new HttpError(response.status >= 500 ? 503 : response.status, payload.detail ?? 'Falha na consulta DuckDB.', 'ANALYTICS_ENGINE_ERROR');
  }
  return payload;
}

export async function runAggregate(userId: string, input: z.infer<typeof aggregateSchema>) {
  const datasetResult = await query<any>('SELECT * FROM datasets WHERE id=$1', [input.datasetId]);
  const dataset = datasetResult.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.');
  await assertWorkspaceAccess(userId, dataset.workspace_id, 'viewer');
  const columns = dataset.columns as DatasetColumn[];
  const validKeys = new Set(columns.map((c) => c.key));
  if (input.groupBy && !validKeys.has(input.groupBy)) throw new HttpError(400, 'Dimensão não encontrada no dataset.');
  if (input.measure && !validKeys.has(input.measure)) throw new HttpError(400, 'Métrica não encontrada no dataset.');
  if (input.aggregation !== 'count' && !input.measure) throw new HttpError(400, 'Selecione uma coluna numérica para esta agregação.');
  if (input.aggregation !== 'count' && columns.find((c) => c.key === input.measure)?.type !== 'number') {
    throw new HttpError(400, 'A agregação selecionada exige uma coluna numérica.');
  }
  for (const filter of input.filters) {
    if (!validKeys.has(filter.column)) throw new HttpError(400, 'Filtro usa uma coluna inexistente: ' + filter.column);
  }

  const asset = await query(
    'SELECT 1 FROM dataset_assets WHERE dataset_id=$1 AND version_number=$2',
    [input.datasetId, dataset.current_version]
  );
  if (asset.rowCount) {
    return enginePost('/internal/aggregate', { ...input, version: Number(dataset.current_version) });
  }
  await queueMaterialization(dataset, userId);

  const result = await query<{ data: DataRow }>(
    'SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC LIMIT 50000',
    [input.datasetId, dataset.current_version]
  );
  const filtered = result.rows.map((r) => r.data).filter((row) => input.filters.every((f) => matches(row, f)));
  const groups = new Map<string, { label: string; values: number[]; count: number }>();
  for (const row of filtered) {
    const rawKey = input.groupBy ? row[input.groupBy] : 'Total';
    const label = rawKey === null || rawKey === undefined || rawKey === '' ? '(vazio)' : String(rawKey);
    const group = groups.get(label) ?? { label, values: [], count: 0 };
    group.count++;
    if (input.measure && typeof row[input.measure] === 'number') group.values.push(row[input.measure] as number);
    groups.set(label, group);
  }
  if (!input.groupBy && groups.size === 0) groups.set('Total', { label: 'Total', values: [], count: 0 });
  let rows = [...groups.values()].map((group) => {
    const values = group.values;
    let value = group.count;
    if (input.aggregation === 'sum') value = values.reduce((a, b) => a + b, 0);
    else if (input.aggregation === 'avg') value = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    else if (input.aggregation === 'min') value = values.length ? Math.min(...values) : 0;
    else if (input.aggregation === 'max') value = values.length ? Math.max(...values) : 0;
    return { label: group.label, value, records: group.count };
  });
  const dateDimension = input.groupBy && columns.find((column) => column.key === input.groupBy)?.type === 'date';
  rows.sort((a, b) => dateDimension ? a.label.localeCompare(b.label) : b.value - a.value);
  rows = rows.slice(0, input.limit);
  return {
    rows, totalRecords: filtered.length, matchedGroups: groups.size,
    dataset: { id: dataset.id, name: dataset.name }, aggregation: input.aggregation,
    engine: 'PostgreSQL JSONB (compatibilidade)', sampled: Number(dataset.row_count) > 50000
  };
}

analyticsRouter.post('/aggregate', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = aggregateSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Configuração de análise inválida.');
  const result = await runAggregate(req.user!.id, parsed.data);
  const dataset = await query<{ workspace_id: string }>('SELECT workspace_id FROM datasets WHERE id=$1', [parsed.data.datasetId]);
  await audit({
    workspaceId: dataset.rows[0]?.workspace_id, actorId: req.user!.id,
    action: 'analysis.aggregate', entityType: 'dataset', entityId: parsed.data.datasetId,
    metadata: { aggregation: parsed.data.aggregation, groupBy: parsed.data.groupBy }, ip: req.ip
  });
  res.json(result);
}));

analyticsRouter.post('/correlation', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = z.object({
    datasetId: z.string().uuid(),
    columns: z.array(z.string().min(1)).min(2).max(12)
  }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe de 2 a 12 colunas para a matriz de correlação.');
  const datasetResult = await query<any>('SELECT * FROM datasets WHERE id=$1', [parsed.data.datasetId]);
  const dataset = datasetResult.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.');
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'viewer');
  const columns = dataset.columns as DatasetColumn[];
  const selected = parsed.data.columns;
  for (const key of selected) {
    if (!columns.some((column) => column.key === key && column.type === 'number')) {
      throw new HttpError(400, 'A coluna ' + key + ' não existe ou não é numérica.');
    }
  }

  const asset = await query(
    'SELECT 1 FROM dataset_assets WHERE dataset_id=$1 AND version_number=$2',
    [dataset.id, dataset.current_version]
  );
  let result: any;
  if (asset.rowCount) {
    result = await enginePost('/internal/correlation', {
      datasetId: dataset.id, version: Number(dataset.current_version), columns: selected
    });
  } else {
    await queueMaterialization(dataset, req.user!.id);
    const rowsResult = await query<{ data: DataRow }>(
      'SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC LIMIT 50000',
      [dataset.id, dataset.current_version]
    );
    const rows = rowsResult.rows.map((item) => item.data);
    const pearson = (a: number[], b: number[]) => {
      const pairs = a.map((value, index) => [value, b[index]] as const)
        .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
      if (pairs.length < 2) return null;
      const meanA = pairs.reduce((sum, pair) => sum + pair[0], 0) / pairs.length;
      const meanB = pairs.reduce((sum, pair) => sum + pair[1], 0) / pairs.length;
      const numerator = pairs.reduce((sum, pair) => sum + (pair[0] - meanA) * (pair[1] - meanB), 0);
      const denominator = Math.sqrt(
        pairs.reduce((sum, pair) => sum + (pair[0] - meanA) ** 2, 0) *
        pairs.reduce((sum, pair) => sum + (pair[1] - meanB) ** 2, 0)
      );
      return denominator ? Number((numerator / denominator).toFixed(4)) : null;
    };
    const matrix = selected.map((rowKey) => ({
      column: rowKey,
      values: selected.map((columnKey) => pearson(
        rows.map((row) => typeof row[rowKey] === 'number' ? row[rowKey] as number : Number.NaN),
        rows.map((row) => typeof row[columnKey] === 'number' ? row[columnKey] as number : Number.NaN)
      ))
    }));
    result = {
      dataset: { id: dataset.id, name: dataset.name }, columns: selected, matrix,
      sampleSize: rows.length, method: 'pearson',
      engine: 'PostgreSQL JSONB (compatibilidade)', sampled: Number(dataset.row_count) > 50000
    };
  }

  await audit({
    workspaceId: dataset.workspace_id, actorId: req.user!.id,
    action: 'analysis.correlation', entityType: 'dataset', entityId: dataset.id,
    metadata: { columns: selected }, ip: req.ip
  });
  res.json(result);
}));
