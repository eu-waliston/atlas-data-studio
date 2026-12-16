import assert from 'node:assert/strict';
import test from 'node:test';
import { coerceValue, inferColumn, normalizeHeader, profileRows } from './data.js';

test('normalizes headers and avoids collisions', () => {
  const used = new Set<string>();
  assert.deepEqual(normalizeHeader('Valor Total', 0, used), { key: 'valor_total', label: 'Valor Total' });
  assert.deepEqual(normalizeHeader('Valor Total', 1, used), { key: 'valor_total_2', label: 'Valor Total' });
  assert.equal(normalizeHeader('__proto__', 2, used).key, 'proto');
});

test('coerces common localized numeric and boolean values', () => {
  assert.equal(coerceValue('1.234,50'), 1234.5);
  assert.equal(coerceValue('27,9'), 27.9);
  assert.equal(coerceValue('true'), true);
  assert.equal(coerceValue(''), null);
  assert.equal(coerceValue('texto'), 'texto');
});

test('infers numeric columns and nullability', () => {
  assert.deepEqual(inferColumn('amount', 'Amount', [10, 20, null]), {
    key: 'amount', label: 'Amount', type: 'number', nullable: true
  });
});

test('profiles completeness, median, quartiles and outliers', () => {
  const profile = profileRows(
    [{ amount: 1 }, { amount: 2 }, { amount: 3 }, { amount: 4 }, { amount: 100 }, { amount: null }],
    [{ key: 'amount', label: 'Valor', type: 'number', nullable: true }]
  )[0];
  assert.equal(profile.total, 6);
  assert.equal(profile.missing, 1);
  assert.equal(profile.completeness, 83.3);
  assert.equal(profile.statistics?.median, 3);
  assert.equal(profile.statistics?.min, 1);
  assert.equal(profile.statistics?.max, 100);
  assert.equal(profile.statistics?.outliers, 1);
});
