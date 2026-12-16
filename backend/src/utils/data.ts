import type { DatasetColumn } from '../types.js';

export type DataRow = Record<string, unknown>;

export function normalizeHeader(raw: unknown, index: number, used: Set<string>) {
  const label = String(raw ?? '').trim() || `Coluna ${index + 1}`;
  let key = label.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || `coluna_${index + 1}`;
  if (/^(constructor|prototype|__proto__)$/i.test(key)) key = `field_${index + 1}`;
  const base = key; let suffix = 2;
  while (used.has(key)) key = `${base}_${suffix++}`;
  used.add(key);
  return { key, label };
}

export function coerceValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = String(value).trim();
  if (!text) return null;
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  const localized = text.match(/^-?\d{1,3}(?:\.\d{3})+,\d+$/) ? text.replace(/\./g, '').replace(',', '.')
    : /^-?\d+,\d+$/.test(text) ? text.replace(',', '.') : text;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(localized)) {
    const number = Number(localized);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

export function inferColumn(key: string, label: string, values: unknown[]): DatasetColumn {
  const present = values.filter((v) => v !== null && v !== undefined && v !== '');
  const nullable = present.length !== values.length;
  if (present.length === 0) return { key, label, type: 'text', nullable: true };
  const booleans = present.every((v) => typeof v === 'boolean');
  const numbers = present.every((v) => typeof v === 'number' && Number.isFinite(v));
  const dates = present.length > 0 && present.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(v) && !Number.isNaN(Date.parse(v)));
  const types = new Set(present.map((v) => typeof v));
  return { key, label, type: booleans ? 'boolean' : numbers ? 'number' : dates ? 'date' : types.size > 1 ? 'mixed' : 'text', nullable };
}

export function profileRows(rows: DataRow[], columns: DatasetColumn[]) {
  return columns.map((column) => {
    const values = rows.map((row) => row[column.key]);
    const present = values.filter((v) => v !== null && v !== undefined && v !== '');
    const distinct = new Set(present.map((v) => String(v))).size;
    const numeric = present.filter((v) => typeof v === 'number') as number[];
    numeric.sort((a, b) => a - b);
    const percentile = (p: number) => numeric.length ? numeric[Math.min(numeric.length - 1, Math.floor((numeric.length - 1) * p))] : null;
    const sum = numeric.reduce((a, b) => a + b, 0);
    const mean = numeric.length ? sum / numeric.length : null;
    const q1 = percentile(0.25);
    const q3 = percentile(0.75);
    const iqr = q1 !== null && q3 !== null ? q3 - q1 : 0;
    const outliers = numeric.length >= 4 && iqr > 0 ? numeric.filter((v) => v < q1! - 1.5 * iqr || v > q3! + 1.5 * iqr).length : 0;
    const stddev = numeric.length && mean !== null ? Math.sqrt(numeric.reduce((acc, value) => acc + (value - mean) ** 2, 0) / numeric.length) : null;
    return {
      ...column,
      total: values.length,
      missing: values.length - present.length,
      distinct,
      completeness: values.length ? Math.round((present.length / values.length) * 1000) / 10 : 0,
      statistics: numeric.length ? { min: numeric[0], max: numeric[numeric.length - 1], mean, median: percentile(0.5), q1, q3, stddev, outliers, sum } : null,
      samples: [...new Set(present.slice(0, 100).map((v) => String(v)))].slice(0, 5)
    };
  });
}
