import { Router } from 'express';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { parse as parseCsv } from 'csv-parse/sync';
import { z } from 'zod';
import { query, pool } from '../db.js';
import { config } from '../config.js';
import { assertWorkspaceAccess } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../utils/http.js';
import { audit } from '../utils/audit.js';
import { coerceValue, inferColumn, normalizeHeader, profileRows, type DataRow } from '../utils/data.js';
import type { AuthRequest, DatasetColumn } from '../types.js';

export const datasetRouter = Router();
const MAX_IN_MEMORY_ROWS = 50_000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1 } });

async function loadDataset(userId: string, datasetId: string) {
  const result = await query<any>('SELECT * FROM datasets WHERE id=$1', [datasetId]);
  const dataset = result.rows[0];
  if (!dataset) throw new HttpError(404, 'Dataset não encontrado.', 'DATASET_NOT_FOUND');
  await assertWorkspaceAccess(userId, dataset.workspace_id, 'viewer');
  return dataset;
}

function detectDelimiter(text: string) {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const candidates = [',', ';', '\t', '|'];
  return candidates.sort((a, b) => first.split(b).length - first.split(a).length)[0] ?? ',';
}

function parseUploadedFile(file: Express.Multer.File): { rows: DataRow[]; originalHeaders: string[]; fileType: string } {
  const ext = file.originalname.split('.').pop()?.toLowerCase();
  let sourceRows: Record<string, unknown>[];
  let rawHeaders: string[];
  let fileType: string;
  if (ext === 'csv' || ext === 'txt') {
    fileType = 'csv';
    const text = file.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const parsed = parseCsv(text, {
      columns: true, delimiter: detectDelimiter(text), bom: true, skip_empty_lines: true,
      relax_column_count: true, trim: true, max_record_size: 1024 * 1024
    }) as Record<string, unknown>[];
    sourceRows = parsed;
    rawHeaders = parsed.length ? Object.keys(parsed[0]) : [];
    if (!rawHeaders.length) {
      const headerLine = text.split(/\r?\n/, 1)[0] ?? '';
      rawHeaders = headerLine.split(detectDelimiter(text));
    }
  } else if (ext === 'xlsx' || ext === 'xls') {
    fileType = ext;
    const workbook = XLSX.read(file.buffer, { type: 'buffer', cellDates: true, dense: false });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) throw new HttpError(400, 'A planilha não possui abas para importar.');
    const sheet = workbook.Sheets[sheetName];
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, raw: false });
    rawHeaders = (matrix[0] ?? []).map((v, i) => String(v ?? `Coluna ${i + 1}`));
    sourceRows = matrix.slice(1).filter((r) => r.some((v) => v !== null && v !== '')).map((line) => {
      const row: Record<string, unknown> = {};
      rawHeaders.forEach((header, i) => { row[header] = line[i] ?? null; });
      return row;
    });
  } else {
    throw new HttpError(415, 'Formato não suportado. Envie um arquivo CSV, XLS ou XLSX.');
  }
  if (!rawHeaders.length) throw new HttpError(400, 'Não foi possível identificar as colunas do arquivo.');
  if (!sourceRows.length) throw new HttpError(400, 'O arquivo não contém linhas de dados.');
  if (sourceRows.length > config.maxDatasetRows) throw new HttpError(413, `O limite atual é de ${config.maxDatasetRows.toLocaleString('pt-BR')} linhas por dataset.`);
  const used = new Set<string>();
  const normalized = rawHeaders.map((header, index) => normalizeHeader(header, index, used));
  const rows: DataRow[] = sourceRows.map((source) => {
    const output: DataRow = {};
    normalized.forEach(({ key, label }, index) => {
      const raw = source[rawHeaders[index]] ?? source[label] ?? null;
      const identifierField = /(^|_)(id|cep|cpf|cnpj|zip|postal|telefone|phone|codigo|code|sku)(_|$)/i.test(key);
      output[key] = identifierField && raw !== null && raw !== undefined && String(raw).trim() !== '' ? String(raw).trim() : coerceValue(raw);
    });
    return output;
  });
  return { rows, originalHeaders: normalized.map((c) => c.label), fileType };
}

async function getRows(datasetId: string, versionNumber: number, limit?: number) {
  const result = await query<{ data: DataRow }>(
    `SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC ${limit ? 'LIMIT $3' : ''}`,
    limit ? [datasetId, versionNumber, limit] : [datasetId, versionNumber]
  );
  return result.rows.map((r) => r.data);
}

async function persistRows(datasetId: string, versionNumber: number, rows: DataRow[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let start = 0; start < rows.length; start += 300) {
      const batch = rows.slice(start, start + 300);
      const values: unknown[] = [];
      const placeholders = batch.map((row, i) => {
        const base = i * 4;
        values.push(datasetId, versionNumber, start + i, JSON.stringify(row));
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4}::jsonb)`;
      });
      await client.query(`INSERT INTO dataset_rows(dataset_id,version_number,row_index,data) VALUES ${placeholders.join(',')}`, values);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

datasetRouter.get('/', asyncRoute(async (req: AuthRequest, res) => {
  const workspaceId = String(req.query.workspaceId ?? '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId é obrigatório.');
  await assertWorkspaceAccess(req.user!.id, workspaceId, 'viewer');
  const result = await query(
    `SELECT d.id,d.name,d.original_filename,d.file_type,d.row_count,d.column_count,d.columns,d.current_version,d.created_at,
            u.full_name AS created_by_name
     FROM datasets d JOIN users u ON u.id=d.created_by
     WHERE d.workspace_id=$1 ORDER BY d.created_at DESC`, [workspaceId]
  );
  res.json({ datasets: result.rows });
}));

datasetRouter.post('/upload', upload.single('file'), asyncRoute(async (req: AuthRequest, res) => {
  const file = req.file;
  if (!file) throw new HttpError(400, 'Selecione um arquivo para importar.');
  const workspaceId = String(req.body.workspaceId ?? '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId é obrigatório.');
  await assertWorkspaceAccess(req.user!.id, workspaceId, 'analyst');
  const parsed = parseUploadedFile(file);
  const columns: DatasetColumn[] = parsed.originalHeaders.map((label, index) => {
    const key = Object.keys(parsed.rows[0] ?? {})[index];
    return inferColumn(key, label, parsed.rows.map((row) => row[key]));
  });
  const baseName = String(req.body.name ?? file.originalname.replace(/\.[^.]+$/, '')).trim().slice(0, 180) || 'Novo dataset';
  const created = await query(
    `INSERT INTO datasets(workspace_id,name,original_filename,file_type,row_count,column_count,columns,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING *`,
    [workspaceId, baseName, file.originalname.slice(0, 255), parsed.fileType, parsed.rows.length, columns.length, JSON.stringify(columns), req.user!.id]
  );
  const dataset = created.rows[0];
  try {
    await query(
      `INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,created_by)
       VALUES($1,1,NULL,$2::jsonb,$3,'Importação inicial',$4)`,
      [dataset.id, JSON.stringify(columns), parsed.rows.length, req.user!.id]
    );
    await persistRows(dataset.id, 1, parsed.rows);
    await query(
      "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) " +
      "VALUES($1,$2,$3,'materialize','queued',$4::jsonb) ON CONFLICT DO NOTHING",
      [workspaceId, req.user!.id, dataset.id, JSON.stringify({ version: 1 })]
    );
  } catch (error) {
    await query('DELETE FROM datasets WHERE id=$1', [dataset.id]);
    throw error;
  }
  await audit({ workspaceId, actorId: req.user!.id, action: 'dataset.import', entityType: 'dataset', entityId: dataset.id, metadata: { rows: parsed.rows.length, columns: columns.length, filename: file.originalname }, ip: req.ip });
  res.status(201).json({ dataset: { ...dataset, preview: parsed.rows.slice(0, 8) } });
}));

datasetRouter.get('/:datasetId', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  const preview = await getRows(dataset.id, dataset.current_version, 15);
  res.json({ dataset, preview });
}));

datasetRouter.get('/:datasetId/rows', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  const page = Math.max(1, Number(req.query.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 25)));
  const offset = (page - 1) * pageSize;
  const result = await query<{ data: DataRow }>(
    'SELECT data FROM dataset_rows WHERE dataset_id=$1 AND version_number=$2 ORDER BY row_index ASC LIMIT $3 OFFSET $4',
    [dataset.id, dataset.current_version, pageSize, offset]
  );
  res.json({ rows: result.rows.map((r) => r.data), page, pageSize, total: dataset.row_count, pages: Math.ceil(dataset.row_count / pageSize) });
}));

datasetRouter.get('/:datasetId/profile', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  const rows = await getRows(dataset.id, dataset.current_version, MAX_IN_MEMORY_ROWS);
  res.json({ profile: profileRows(rows, dataset.columns as DatasetColumn[]), sampleSize: rows.length, rowCount: dataset.row_count, sampled: rows.length < Number(dataset.row_count) });
}));

datasetRouter.post('/:datasetId/transform', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'analyst');
  if (Number(dataset.row_count) > MAX_IN_MEMORY_ROWS) throw new HttpError(413, 'Transformações em memória estão limitadas a 50 mil linhas. Aplique transformações assíncronas em uma próxima versão.');
  const operationSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('rename'), from: z.string().min(1), to: z.string().min(1).max(80) }),
    z.object({ type: z.literal('drop'), column: z.string().min(1) }),
    z.object({ type: z.literal('trim'), column: z.string().min(1) }),
    z.object({ type: z.literal('fill'), column: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) })
  ]);
  const parsed = z.object({ operations: z.array(operationSchema).min(1).max(20) }).safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Operações de transformação inválidas.');
  let columns = [...dataset.columns] as DatasetColumn[];
  let rows = await getRows(dataset.id, dataset.current_version);
  for (const op of parsed.data.operations) {
    if (op.type === 'rename') {
      if (!columns.some((c) => c.key === op.from)) throw new HttpError(400, `Coluna inexistente: ${op.from}`);
      const newKey = op.to.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
      if (!newKey || columns.some((c) => c.key === newKey)) throw new HttpError(400, 'Nome de coluna inválido ou já utilizado.');
      rows = rows.map((row) => { const { [op.from]: value, ...rest } = row; return { ...rest, [newKey]: value }; });
      columns = columns.map((c) => c.key === op.from ? { ...c, key: newKey, label: op.to } : c);
    } else if (op.type === 'drop') {
      if (!columns.some((c) => c.key === op.column)) throw new HttpError(400, `Coluna inexistente: ${op.column}`);
      rows = rows.map((row) => { const { [op.column]: _removed, ...rest } = row; return rest; });
      columns = columns.filter((c) => c.key !== op.column);
    } else if (op.type === 'trim') {
      if (!columns.some((c) => c.key === op.column)) throw new HttpError(400, `Coluna inexistente: ${op.column}`);
      rows = rows.map((row) => ({ ...row, [op.column]: typeof row[op.column] === 'string' ? (row[op.column] as string).trim() : row[op.column] }));
    } else if (op.type === 'fill') {
      if (!columns.some((c) => c.key === op.column)) throw new HttpError(400, `Coluna inexistente: ${op.column}`);
      rows = rows.map((row) => row[op.column] === null || row[op.column] === undefined || row[op.column] === '' ? { ...row, [op.column]: op.value } : row);
    }
  }
  columns = columns.map((c) => inferColumn(c.key, c.label, rows.map((row) => row[c.key])));
  const previousVersion = Number(dataset.current_version ?? 1);
  const maxVersionResult = await query<{ next_version: number }>(
    'SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM dataset_versions WHERE dataset_id=$1',
    [dataset.id]
  );
  const nextVersion = Number(maxVersionResult.rows[0]?.next_version ?? previousVersion + 1);
  const descriptions = parsed.data.operations.map((op) => {
    if (op.type === 'rename') return `Renomear ${op.from} para ${op.to}`;
    if (op.type === 'drop') return `Remover ${op.column}`;
    if (op.type === 'trim') return `Aparar ${op.column}`;
    return `Preencher ${op.column}`;
  });
  const description = descriptions.join(' · ').slice(0, 240);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,transformations,created_by)
       VALUES($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8)`,
      [dataset.id, nextVersion, previousVersion, JSON.stringify(columns), rows.length, description, JSON.stringify(parsed.data.operations), req.user!.id]
    );
    for (let start = 0; start < rows.length; start += 250) {
      const batch = rows.slice(start, start + 250);
      const values: unknown[] = [];
      const placeholders = batch.map((row, i) => {
        const base = i * 4;
        values.push(dataset.id, nextVersion, start + i, JSON.stringify(row));
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4}::jsonb)`;
      });
      await client.query(`INSERT INTO dataset_rows(dataset_id,version_number,row_index,data) VALUES ${placeholders.join(',')}`, values);
    }
    await client.query(
      'UPDATE datasets SET columns=$2::jsonb,column_count=$3,row_count=$4,current_version=$5,updated_at=NOW() WHERE id=$1',
      [dataset.id, JSON.stringify(columns), columns.length, rows.length, nextVersion]
    );
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  await query(
    "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) " +
    "VALUES($1,$2,$3,'materialize','queued',$4::jsonb) ON CONFLICT DO NOTHING",
    [dataset.workspace_id, req.user!.id, dataset.id, JSON.stringify({ version: nextVersion })]
  );
  await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'dataset.transform', entityType: 'dataset', entityId: dataset.id, metadata: { version: nextVersion, parentVersion: previousVersion, operations: parsed.data.operations }, ip: req.ip });
  res.json({ message: 'Nova versão criada.', version: nextVersion, columns, rowCount: rows.length });
}));

datasetRouter.get('/:datasetId/versions', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  const result = await query(
    `SELECT version_number,parent_version,row_count,description,transformations,created_at,created_by
     FROM dataset_versions WHERE dataset_id=$1 ORDER BY version_number DESC`,
    [dataset.id]
  );
  res.json({ currentVersion: dataset.current_version, versions: result.rows });
}));

datasetRouter.post('/:datasetId/versions/:versionNumber/restore', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'analyst');
  const versionNumber = Number(String(req.params.versionNumber));
  if (!Number.isInteger(versionNumber) || versionNumber < 1) throw new HttpError(400, 'Versão inválida.');
  const version = await query<{ columns: DatasetColumn[]; row_count: number }>(
    'SELECT columns,row_count FROM dataset_versions WHERE dataset_id=$1 AND version_number=$2',
    [dataset.id, versionNumber]
  );
  if (!version.rows[0]) throw new HttpError(404, 'Versão não encontrada.');
  await query(
    'UPDATE datasets SET current_version=$2,columns=$3::jsonb,column_count=$4,row_count=$5,updated_at=NOW() WHERE id=$1',
    [dataset.id, versionNumber, JSON.stringify(version.rows[0].columns), version.rows[0].columns.length, version.rows[0].row_count]
  );
  await query(
    "INSERT INTO analytics_jobs(workspace_id,requested_by,dataset_id,job_type,status,payload) " +
    "VALUES($1,$2,$3,'materialize','queued',$4::jsonb) ON CONFLICT DO NOTHING",
    [dataset.workspace_id, req.user!.id, dataset.id, JSON.stringify({ version: versionNumber })]
  );
  await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'dataset.version.restore', entityType: 'dataset', entityId: dataset.id, metadata: { version: versionNumber, previousVersion: dataset.current_version }, ip: req.ip });
  res.json({ message: `Versão ${versionNumber} restaurada.`, version: versionNumber });
}));

datasetRouter.get('/:datasetId/export.csv', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  if (Number(dataset.row_count) > MAX_IN_MEMORY_ROWS) throw new HttpError(413, 'A exportação síncrona está limitada a 50 mil linhas. Exportação em streaming será adicionada em uma próxima etapa.');
  const rows = await getRows(dataset.id, dataset.current_version);
  const columns = dataset.columns as DatasetColumn[];
  const quote = (value: unknown) => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[=+@\-\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [columns.map((c) => quote(c.label)).join(','), ...rows.map((row) => columns.map((c) => quote(row[c.key])).join(','))];
  await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'dataset.export', entityType: 'dataset', entityId: dataset.id, metadata: { rows: rows.length, format: 'csv' }, ip: req.ip });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${dataset.name.replace(/[^a-z0-9-_]/gi, '_')}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n'));
}));

datasetRouter.get('/:datasetId/quarantine', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'analyst');
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)));
  const [count, rows] = await Promise.all([
    query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM dataset_quarantine_rows WHERE dataset_id=$1',
      [dataset.id]
    ),
    query(
      'SELECT source_row_number,reason,raw_record,created_at FROM dataset_quarantine_rows ' +
      'WHERE dataset_id=$1 ORDER BY source_row_number ASC LIMIT $2',
      [dataset.id, limit]
    )
  ]);
  res.json({
    datasetId: dataset.id,
    quarantinedRows: Number(count.rows[0]?.count ?? 0),
    limit,
    rows: rows.rows
  });
}));

datasetRouter.delete('/:datasetId', asyncRoute(async (req: AuthRequest, res) => {
  const dataset = await loadDataset(req.user!.id, String(req.params.datasetId));
  await assertWorkspaceAccess(req.user!.id, dataset.workspace_id, 'admin');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const assets = await client.query<{ raw_object_key: string | null; parquet_object_key: string }>(
      'SELECT raw_object_key,parquet_object_key FROM dataset_assets WHERE dataset_id=$1',
      [dataset.id]
    );
    const exports = await client.query<{ object_key: string | null }>(
      "SELECT result->>'objectKey' AS object_key FROM analytics_jobs WHERE dataset_id=$1 AND job_type='export'",
      [dataset.id]
    );
    const objectKeys = [...new Set([
      ...assets.rows.flatMap((asset) => [asset.raw_object_key, asset.parquet_object_key]),
      ...exports.rows.map((item) => item.object_key)
    ].filter((key): key is string => Boolean(key)))];
    if (objectKeys.length) {
      await client.query(
        "INSERT INTO object_storage_deletions(workspace_id,object_keys) VALUES($1,$2)",
        [dataset.workspace_id, objectKeys]
      );
    }
    await client.query('DELETE FROM datasets WHERE id=$1', [dataset.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await audit({ workspaceId: dataset.workspace_id, actorId: req.user!.id, action: 'dataset.delete', entityType: 'dataset', entityId: dataset.id, metadata: { objectCleanupQueued: true }, ip: req.ip });
  res.status(204).send();
}));
