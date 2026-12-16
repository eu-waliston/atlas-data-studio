import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import type { AuthRequest, DatasetColumn } from '../types.js';
import type { DataRow } from '../utils/data.js';
import { runParquetQuery, sqlIdentifier } from '../duckdb.js';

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

async function runParquetAggregate(objectKey: string, input: z.infer<typeof aggregateSchema>, columns: DatasetColumn[], dataset: { id: string; name: string }) {
  const filters = input.filters.map((filter) => {
    const column = sqlIdentifier(filter.column);
    const value = String(filter.value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "''");
    if (filter.operator === 'isEmpty') return `(${column} IS NULL OR CAST(${column} AS VARCHAR)='')`;
    if (filter.operator === 'notEmpty') return `(${column} IS NOT NULL AND CAST(${column} AS VARCHAR)<>'')`;
    if (filter.operator === 'contains') return `contains(lower(CAST(${column} AS VARCHAR)),lower('${value}'))`;
    if (filter.operator === 'eq' || filter.operator === 'neq') return `CAST(${column} AS VARCHAR) ${filter.operator === 'eq' ? '=' : '<>'} '${value}'`;
    const numeric = Number(filter.value);
    if (!Number.isFinite(numeric)) throw new HttpError(400, 'Filtros comparativos exigem um valor numérico.');
    const operator = ({ gt: '>', gte: '>=', lt: '<', lte: '<=' } as Record<string,string>)[filter.operator];
    return `TRY_CAST(${column} AS DOUBLE) ${operator} ${numeric}`;
  });
  const where = filters.length ? 'WHERE ' + filters.join(' AND ') : '';
  const groupExpression = input.groupBy ? `COALESCE(CAST(${sqlIdentifier(input.groupBy)} AS VARCHAR),'(vazio)')` : "'Total'";
  const metric = input.aggregation === 'count' ? 'COUNT(*)' :
    `${input.aggregation.toUpperCase()}(TRY_CAST(${sqlIdentifier(input.measure!)} AS DOUBLE))`;
  const groupBy = input.groupBy ? 'GROUP BY 1' : '';
  const orderBy = input.groupBy && columns.find(column => column.key === input.groupBy)?.type === 'date'
    ? 'label ASC' : 'value DESC';
  const rows = await runParquetQuery<Record<string, unknown>>(objectKey, path =>
    `SELECT label,value,records,SUM(records) OVER() AS total_records,COUNT(*) OVER() AS matched_groups FROM (
      SELECT ${groupExpression} AS label,COALESCE(${metric},0) AS value,COUNT(*) AS records
      FROM read_parquet(${path}) ${where} ${groupBy}
    ) grouped ORDER BY ${orderBy} LIMIT ${input.limit}`
  );
  return {
    rows: rows.map(row => ({ label: String(row.label), value: Number(row.value ?? 0), records: Number(row.records ?? 0) })),
    totalRecords: Number(rows[0]?.total_records ?? 0),
    matchedGroups: Number(rows[0]?.matched_groups ?? 0),
    dataset,
    aggregation: input.aggregation
  };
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
  for (const filter of input.filters) if (!validKeys.has(filter.column)) throw new HttpError(400, `Filtro usa uma coluna inexistente: ${filter.column}`);

  const storageVersion = await query<{ storage_object_key: string | null }>(
    'SELECT storage_object_key FROM dataset_versions WHERE dataset_id=$1 AND version_number=$2',
    [input.datasetId, dataset.current_version]
  );
  const storageKey = storageVersion.rows[0]?.storage_object_key;
  if (storageKey) return runParquetAggregate(storageKey, input, columns, { id: dataset.id, name: dataset.name });
  const result = await query<{ data: DataRow }>(
    'SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC LIMIT 50000', [input.datasetId, dataset.current_version]
  );
  const filtered = result.rows.map((r) => r.data).filter((row) => input.filters.every((f) => matches(row, f)));
  const groups = new Map<string, { label: string; values: number[]; count: number }>();
  for (const row of filtered) {
    const rawKey = input.groupBy ? row[input.groupBy] : 'Total';
    const label = rawKey === null || rawKey === undefined || rawKey === '' ? '(vazio)' : String(rawKey);
    const key = label;
    const group = groups.get(key) ?? { label, values: [], count: 0 };
    group.count++;
    if (input.measure && typeof row[input.measure] === 'number') group.values.push(row[input.measure] as number);
    groups.set(key, group);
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
  return { rows, totalRecords: filtered.length, matchedGroups: groups.size, dataset: { id: dataset.id, name: dataset.name }, aggregation: input.aggregation };
}

analyticsRouter.post('/aggregate', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = aggregateSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Configuração de análise inválida.');
  const result = await runAggregate(req.user!.id, parsed.data);
  const dataset = await query<{ workspace_id: string }>('SELECT workspace_id FROM datasets WHERE id=$1', [parsed.data.datasetId]);
  await audit({ workspaceId: dataset.rows[0]?.workspace_id, actorId: req.user!.id, action: 'analysis.aggregate', entityType: 'dataset', entityId: parsed.data.datasetId, metadata: { aggregation: parsed.data.aggregation, groupBy: parsed.data.groupBy }, ip: req.ip });
  res.json(result);
}));


analyticsRouter.post('/correlation', asyncRoute(async (req: AuthRequest, res) => {
  const parsed = z.object({ datasetId: z.string().uuid(), columns: z.array(z.string().min(1)).min(2).max(12) }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Informe de 2 a 12 colunas para a matriz de correlação.');
  const datasetResult = await query<any>('SELECT * FROM datasets WHERE id=$1', [parsed.data.datasetId]);
  const dataset = datasetResult.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.');
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'viewer');
  const columns = dataset.columns as DatasetColumn[];
  const selected = parsed.data.columns;
  for (const key of selected) {
    if (!columns.some((column) => column.key === key && column.type === 'number')) {
      throw new HttpError(400, `A coluna ${key} não existe ou não é numérica.`);
    }
  }
  const storageVersion = await query<{ storage_object_key: string | null }>(
    'SELECT storage_object_key FROM dataset_versions WHERE dataset_id=$1 AND version_number=$2',
    [dataset.id, dataset.current_version]
  );
  const storageKey = storageVersion.rows[0]?.storage_object_key;
  if (storageKey) {
    const aliases = selected.map((a, i) => selected.map((b, j) => `corr(TRY_CAST(${sqlIdentifier(a)} AS DOUBLE),TRY_CAST(${sqlIdentifier(b)} AS DOUBLE)) AS ${sqlIdentifier('corr_' + i + '_' + j)}`).join(',')).join(',');
    const rows = await runParquetQuery<Record<string, unknown>>(storageKey, path => `SELECT ${aliases} FROM read_parquet(${path})`);
    const values = rows[0] ?? {};
    const matrix = selected.map((rowKey, i) => ({ column: rowKey, values: selected.map((_columnKey, j) => {
      const value = values['corr_' + i + '_' + j];
      return value === null || value === undefined ? null : Number(Number(value).toFixed(4));
    }) }));
    await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'analysis.correlation', entityType: 'dataset', entityId: dataset.id, metadata: { columns: selected }, ip: req.ip });
    return res.json({ dataset: { id: dataset.id, name: dataset.name }, columns: selected, matrix, sampleSize: Number(dataset.row_count), method: 'pearson' });
  }
  const result = await query<{ data: DataRow }>('SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC LIMIT 50000', [dataset.id, dataset.current_version]);
  const rows = result.rows.map((item) => item.data);
  const pearson = (a: number[], b: number[]) => {
    const pairs = a.map((value, index) => [value, b[index]] as const).filter(([x,y]) => Number.isFinite(x) && Number.isFinite(y));
    if (pairs.length < 2) return null;
    const meanA = pairs.reduce((s,p)=>s+p[0],0)/pairs.length;
    const meanB = pairs.reduce((s,p)=>s+p[1],0)/pairs.length;
    const numerator = pairs.reduce((s,p)=>s+(p[0]-meanA)*(p[1]-meanB),0);
    const denominator = Math.sqrt(pairs.reduce((s,p)=>s+(p[0]-meanA)**2,0)*pairs.reduce((s,p)=>s+(p[1]-meanB)**2,0));
    return denominator ? Number((numerator/denominator).toFixed(4)) : null;
  };
  const matrix = selected.map((rowKey) => ({ column: rowKey, values: selected.map((columnKey) => pearson(
    rows.map((row) => typeof row[rowKey] === 'number' ? row[rowKey] as number : Number.NaN),
    rows.map((row) => typeof row[columnKey] === 'number' ? row[columnKey] as number : Number.NaN)
  )) }));
  await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'analysis.correlation', entityType: 'dataset', entityId: dataset.id, metadata: { columns: selected }, ip: req.ip });
  res.json({ dataset: { id: dataset.id, name: dataset.name }, columns: selected, matrix, sampleSize: rows.length, method: 'pearson' });
}));
