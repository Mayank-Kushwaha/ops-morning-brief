'use strict';
/** Pure aggregation helpers over normalised rows. No I/O, unit-tested. */

function filterRows(rows, { service = 'all', from = null, to = null, q = '' } = {}) {
  const needle = q.trim().toLowerCase();
  return rows.filter((r) =>
    (service === 'all' || r.service === service) &&
    (!from || r.date >= from) &&
    (!to || r.date <= to) &&
    (!needle || r.service.includes(needle) || r.region.toLowerCase().includes(needle)));
}

function aggregate(rows) {
  const requests = rows.reduce((t, r) => t + r.requests, 0);
  const errors = rows.reduce((t, r) => t + r.errors, 0);
  const costRows = rows.filter((r) => r.cost_usd !== null);
  const latRows = rows.filter((r) => r.p95_ms !== null);
  return {
    rows: rows.length,
    requests,
    errors,
    errorRate: requests ? errors / requests : 0,
    costUsd: costRows.reduce((t, r) => t + r.cost_usd, 0),
    costRowsExcluded: rows.length - costRows.length,
    // Mean of daily p95s (the feed has no request-weighted latency; labelled as such in the UI).
    avgP95Ms: latRows.length ? latRows.reduce((t, r) => t + r.p95_ms, 0) / latRows.length : null,
    latencyRowsExcluded: rows.length - latRows.length,
  };
}

/** Daily series for sparklines / trend chart. Missing days stay null (a gap, not a zero). */
function dailySeries(rows, allDates) {
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  return allDates.map((date) => {
    const day = byDate.get(date);
    if (!day) return { date, requests: null, errors: null, errorRate: null, costUsd: null, avgP95Ms: null };
    const a = aggregate(day);
    return { date, requests: a.requests, errors: a.errors, errorRate: a.errorRate, costUsd: a.costUsd, avgP95Ms: a.avgP95Ms };
  });
}

function shiftDate(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daySpan(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
}

/**
 * Current period vs the immediately preceding period of equal length,
 * restricted to data that exists. Returns null deltas when there is no
 * prior period to compare against (never invents a baseline).
 */
function comparePeriods(rows, { service, q, from, to }) {
  const span = daySpan(from, to);
  const priorTo = shiftDate(from, -1);
  const priorFrom = shiftDate(priorTo, -(span - 1));
  const current = aggregate(filterRows(rows, { service, q, from, to }));
  const priorRows = filterRows(rows, { service, q, from: priorFrom, to: priorTo });
  const prior = priorRows.length ? aggregate(priorRows) : null;
  const delta = (cur, pri) => (pri === null || pri === 0 ? null : (cur - pri) / pri);
  return {
    current, prior,
    priorRange: prior ? { from: priorFrom, to: priorTo } : null,
    deltas: prior ? {
      requests: delta(current.requests, prior.requests),
      errorRate: delta(current.errorRate, prior.errorRate),
      costUsd: delta(current.costUsd, prior.costUsd),
      avgP95Ms: current.avgP95Ms !== null && prior.avgP95Ms ? delta(current.avgP95Ms, prior.avgP95Ms) : null,
    } : { requests: null, errorRate: null, costUsd: null, avgP95Ms: null },
  };
}

/**
 * Per-service health: last 7 days of the selected range vs the 7 before.
 * A service is flagged "worsening" when its error rate rises by both
 * >= 0.15 percentage points AND >= 40% relative (so tiny bases don't cry
 * wolf), or its mean p95 rises >= 50% with at least +50ms absolute.
 */
function serviceHealth(rows, { from, to }) {
  const services = [...new Set(rows.map((r) => r.service))].sort();
  const lastFrom = shiftDate(to, -6);
  const prevTo = shiftDate(lastFrom, -1);
  const prevFrom = shiftDate(prevTo, -6);
  return services.map((service) => {
    const svc = rows.filter((r) => r.service === service && r.date >= from && r.date <= to);
    const last = aggregate(svc.filter((r) => r.date >= lastFrom));
    const prevRows = svc.filter((r) => r.date >= prevFrom && r.date <= prevTo);
    const prev = prevRows.length ? aggregate(prevRows) : null;
    const total = aggregate(svc);
    const reasons = [];
    if (prev) {
      const pp = (last.errorRate - prev.errorRate) * 100;
      const rel = prev.errorRate ? (last.errorRate - prev.errorRate) / prev.errorRate : 0;
      if (pp >= 0.15 && rel >= 0.4) {
        reasons.push(`error rate ${(prev.errorRate * 100).toFixed(2)}% -> ${(last.errorRate * 100).toFixed(2)}% (last 7d vs prior 7d)`);
      }
      if (last.avgP95Ms !== null && prev.avgP95Ms &&
          last.avgP95Ms - prev.avgP95Ms >= 50 && last.avgP95Ms / prev.avgP95Ms >= 1.5) {
        reasons.push(`mean daily p95 ${Math.round(prev.avgP95Ms)}ms -> ${Math.round(last.avgP95Ms)}ms`);
      }
    }
    return {
      service, region: svc[0] ? svc[0].region : 'unknown',
      total, last7: last, prev7: prev,
      worsening: reasons.length > 0, reasons,
    };
  }).sort((a, b) => Number(b.worsening) - Number(a.worsening) || b.last7.errorRate - a.last7.errorRate);
}

module.exports = { filterRows, aggregate, dailySeries, comparePeriods, serviceHealth, shiftDate, daySpan };
