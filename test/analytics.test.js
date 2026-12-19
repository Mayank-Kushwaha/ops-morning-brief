'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, dailySeries, comparePeriods, serviceHealth } = require('../lib/analytics');

const mk = (date, service, requests, errors, p95_ms = 100, cost_usd = 10) =>
  ({ date, service, region: 'r1', requests, errors, p95_ms, cost_usd });

test('aggregate excludes null cost/latency and reports the exclusions', () => {
  const a = aggregate([mk('2026-10-01', 'a', 100, 5), mk('2026-10-02', 'a', 100, 5, null, null)]);
  assert.equal(a.requests, 200);
  assert.equal(a.errorRate, 0.05);
  assert.equal(a.costUsd, 10);
  assert.equal(a.costRowsExcluded, 1);
  assert.equal(a.avgP95Ms, 100);
  assert.equal(a.latencyRowsExcluded, 1);
});

test('dailySeries keeps missing days as null gaps, not zeros', () => {
  const s = dailySeries([mk('2026-10-01', 'a', 100, 1)], ['2026-10-01', '2026-10-02']);
  assert.equal(s[0].requests, 100);
  assert.equal(s[1].requests, null);
});

test('comparePeriods uses the equal-length prior period; no baseline is invented', () => {
  const rows = [];
  for (let d = 1; d <= 14; d++) {
    const date = `2026-10-${String(d).padStart(2, '0')}`;
    rows.push(mk(date, 'a', 100, d > 7 ? 4 : 2));
  }
  const cmp = comparePeriods(rows, { service: 'all', q: '', from: '2026-10-08', to: '2026-10-14' });
  assert.equal(cmp.priorRange.from, '2026-10-01');
  assert.ok(Math.abs(cmp.deltas.errorRate - 1) < 1e-9); // 2% -> 4%
  const noPrior = comparePeriods(rows, { service: 'all', q: '', from: '2026-10-01', to: '2026-10-14' });
  assert.equal(noPrior.prior, null);
  assert.equal(noPrior.deltas.errorRate, null);
});

test('serviceHealth flags a genuinely worsening service, not a stable one', () => {
  const rows = [];
  for (let d = 1; d <= 30; d++) {
    const date = `2026-10-${String(d).padStart(2, '0')}`;
    rows.push(mk(date, 'stable', 10000, 20, 100));
    rows.push(mk(date, 'degrading', 10000, d > 23 ? 300 : 80, d > 23 ? 900 : 300));
  }
  const health = serviceHealth(rows, { from: '2026-10-01', to: '2026-10-30' });
  assert.equal(health[0].service, 'degrading');
  assert.equal(health[0].worsening, true);
  assert.match(health[0].reasons.join(' '), /error rate/);
  assert.equal(health.find((h) => h.service === 'stable').worsening, false);
});

test('tiny-base error-rate wiggles do not flag as worsening', () => {
  const rows = [];
  for (let d = 1; d <= 30; d++) {
    const date = `2026-10-${String(d).padStart(2, '0')}`;
    rows.push(mk(date, 'quiet', 100000, d > 23 ? 60 : 40, 50)); // 0.04% -> 0.06%
  }
  const [h] = serviceHealth(rows, { from: '2026-10-01', to: '2026-10-30' });
  assert.equal(h.worsening, false);
});
