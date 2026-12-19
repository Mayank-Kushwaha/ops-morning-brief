'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalise } = require('../lib/normalise');

const row = (over = {}) => ({
  date: '2026-10-01', service: 'auth-api', region: 'ap-south-1',
  requests: 1000, errors: 10, p95_ms: 90, cost_usd: 12.5, ...over,
});

test('exact duplicate is dropped and counted, not double-counted', () => {
  const { rows, quality } = normalise([row(), row()]);
  assert.equal(rows.length, 1);
  assert.equal(quality.stats.exactDuplicatesDropped, 1);
});

test('conflicting duplicate is quarantined; first row kept', () => {
  const { rows, quality } = normalise([row(), row({ requests: 9999 })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].requests, 1000);
  assert.equal(quality.stats.conflictingDuplicatesQuarantined, 1);
});

test('service name case is repaired, then deduped against the canonical name', () => {
  const { rows, quality } = normalise([row(), row({ service: 'Auth-API', requests: 5000 })]);
  assert.equal(rows.length, 1);
  assert.equal(quality.stats.conflictingDuplicatesQuarantined, 1);
});

test('null p95 and negative cost become null but the row is kept', () => {
  const { rows, quality } = normalise([row({ p95_ms: null, cost_usd: -4 })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].p95_ms, null);
  assert.equal(rows[0].cost_usd, null);
  assert.equal(quality.stats.nullLatency, 1);
  assert.equal(quality.stats.invalidCost, 1);
});

test('malformed rows are rejected with reasons', () => {
  const { rows, quality } = normalise([
    row({ date: '01/10/2026' }), row({ requests: 'many' }),
    row({ errors: 5000 }), null, row(),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(quality.stats.rejectedRows, 4);
});

test('missing service-days are reported, including suspected mislabel note', () => {
  const { quality } = normalise([
    row(), row({ service: 'search', region: 'ap-southeast-1' }),
    row({ date: '2026-10-02' }),
    row({ date: '2026-10-02', requests: 777 }), // conflict; search missing that day
  ]);
  assert.equal(quality.stats.missingServiceDays, 1);
  const missing = quality.issues.find((i) => i.type === 'missing-day');
  assert.match(missing.message, /search/);
  assert.match(missing.message, /mislabelled/);
});

test('real dataset: known rough edges are found and handled', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'service-usage.json'), 'utf8'));
  const { rows, quality } = normalise(raw);
  assert.equal(quality.stats.inputRows, 241);
  assert.equal(quality.stats.exactDuplicatesDropped, 1);        // payments-api 2026-10-12
  assert.equal(quality.stats.conflictingDuplicatesQuarantined, 1); // "Payments-API" 2026-10-19
  assert.equal(quality.stats.nullLatency, 2);
  assert.equal(quality.stats.invalidCost, 1);                    // search cost -130.28
  assert.equal(quality.stats.missingServiceDays, 1);             // web-gateway 2026-10-19
  assert.equal(rows.length, 239);
  assert.equal(quality.services.length, 8);
});
