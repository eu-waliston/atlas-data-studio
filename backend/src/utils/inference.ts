import type { DatasetColumn } from '../types.js';

export type InferenceKind = 'number' | 'boolean' | 'date' | 'text';
export type InferenceCounts = Record<InferenceKind, number>;

export function classifyInferenceValue(value: unknown): InferenceKind | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) && !Number.isNaN(Date.parse(value))) return 'date';
  return 'text';
}

export function createInferenceCounts(): InferenceCounts {
  return { number: 0, boolean: 0, date: 0, text: 0 };
}

export function inferGlobalColumn(
  key: string,
  label: string,
  counts: InferenceCounts,
  nullable: boolean,
  strictTypeThreshold = 0.98
): DatasetColumn {
  const entries = Object.entries(counts) as [InferenceKind, number][];
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (!total) return { key, label, type: 'text', nullable: true };

  const nonText = entries.filter(([kind]) => kind !== 'text').sort((a, b) => b[1] - a[1]);
  const dominant = nonText[0];
  const type = dominant && dominant[1] / total >= strictTypeThreshold
    ? dominant[0]
    : entries.filter(([, count]) => count > 0).length === 1
      ? entries.find(([, count]) => count > 0)![0]
      : 'mixed';

  return { key, label, type, nullable };
}

export function quarantineReasons(
  row: Record<string, unknown>,
  columns: DatasetColumn[]
): string[] {
  const reasons: string[] = [];
  for (const column of columns) {
    const value = row[column.key];
    const kind = classifyInferenceValue(value);
    if (!kind || column.type === 'mixed' || column.type === 'text') continue;
    if (kind !== column.type) {
      reasons.push(`Coluna "${column.label}" esperava ${column.type}, recebeu ${kind}.`);
    }
  }
  return reasons;
}
