'use strict';
/**
 * GitHub Pages static build: there is no Node server on Pages, so this shim
 * intercepts the dashboard's fetch('/api/...') calls and computes the exact
 * same responses client-side, using the same pure code as the server
 * (lib/normalise.js + lib/analytics.js, inlined below) over the bundled
 * dataset (service-usage.json, fetched relative to this page).
 * Response shapes match server.js exactly, so public/app.js runs unchanged.
 */
(function () {
  const realFetch = window.fetch.bind(window);
  let statePromise = null;

  function loadState() {
    if (!statePromise) {
      statePromise = realFetch('service-usage.json')
        .then((r) => { if (!r.ok) throw new Error('dataset fetch failed: ' + r.status); return r.json(); })
        .then((raw) => {
          const { rows, quality } = normalise(raw);
          const allDates = [...new Set(rows.map((r) => r.date))].sort();
          return { rows, quality, allDates };
        });
    }
    return statePromise;
  }

  // Same query parsing as server.js parseQuery().
  function parseQuery(url, quality) {
    const service = url.searchParams.get('service') || 'all';
    const q = (url.searchParams.get('q') || '').slice(0, 80);
    let from = url.searchParams.get('from') || quality.dateRange.from;
    let to = url.searchParams.get('to') || quality.dateRange.to;
    if (!isValidDate(from)) from = quality.dateRange.from;
    if (!isValidDate(to)) to = quality.dateRange.to;
    if (from > to) [from, to] = [to, from];
    return { service, q, from, to };
  }

  function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  async function handleApi(url) {
    const { rows, quality, allDates } = await loadState();
    if (url.pathname.endsWith('/api/meta')) {
      return jsonResponse(200, { services: quality.services, dateRange: quality.dateRange, quality });
    }
    if (url.pathname.endsWith('/api/summary')) {
      const params = parseQuery(url, quality);
      const datesInRange = allDates.filter((d) => d >= params.from && d <= params.to);
      const filtered = filterRows(rows, params);
      return jsonResponse(200, {
        params,
        ...comparePeriods(rows, params),
        series: dailySeries(filtered, datesInRange),
        health: serviceHealth(filterRows(rows, { service: params.service, q: params.q }), params),
      });
    }
    if (url.pathname.endsWith('/api/rows')) {
      return jsonResponse(200, { rows: filterRows(rows, parseQuery(url, quality)) });
    }
    return jsonResponse(404, { error: 'unknown endpoint' });
  }

  window.fetch = function (input, init) {
    const rawUrl = typeof input === 'string' ? input : input.url;
    let url;
    try { url = new URL(rawUrl, window.location.href); } catch (e) { return realFetch(input, init); }
    if (url.pathname.includes('/api/')) return handleApi(url);
    return realFetch(input, init);
  };

  // ---- lib/normalise.js (inlined verbatim, minus module.exports) ----
/**
 * Normaliser for the raw service-usage feed.
 *
 * Policy: never silently clean. Every repair or rejection is counted and
 * returned in `quality.issues` so the dashboard can show it. Rows that
 * cannot be trusted are quarantined (excluded from aggregates) rather
 * than guessed at.
 *
 * Rules:
 *  - service names are trimmed + lower-cased ("Payments-API" -> "payments-api"),
 *    counted as a repair.
 *  - exact duplicate rows (same date+service, identical metrics) are dropped.
 *  - conflicting duplicates (same date+service, different metrics) are
 *    quarantined: we keep the first row, exclude the later one, and flag it.
 *    If another service is missing that same date, we note the suspicion
 *    that the row was mislabelled instead of silently reassigning it.
 *  - null / non-numeric p95_ms becomes null (excluded from latency averages).
 *  - negative cost_usd is treated as invalid -> null (excluded from cost
 *    totals); a credit/refund would need a separate field, not a negative.
 *  - rows with an invalid date, empty service, or non-numeric/negative
 *    requests/errors are rejected outright.
 *  - missing service-days inside the covered date range are reported.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function sameMetrics(a, b) {
  return a.requests === b.requests && a.errors === b.errors &&
    a.p95_ms === b.p95_ms && a.cost_usd === b.cost_usd && a.region === b.region;
}

function normalise(rawRows) {
  const issues = [];
  const rows = [];
  const byKey = new Map();
  const stats = {
    inputRows: Array.isArray(rawRows) ? rawRows.length : 0,
    keptRows: 0,
    exactDuplicatesDropped: 0,
    conflictingDuplicatesQuarantined: 0,
    rejectedRows: 0,
    serviceNamesRepaired: 0,
    nullLatency: 0,
    invalidCost: 0,
    missingServiceDays: 0,
  };

  if (!Array.isArray(rawRows)) {
    issues.push({ type: 'fatal', message: 'Dataset is not an array; nothing could be loaded.' });
    return { rows, quality: { stats, issues, services: [], dateRange: null } };
  }

  rawRows.forEach((raw, index) => {
    const reject = (reason) => {
      stats.rejectedRows += 1;
      issues.push({ type: 'rejected', index, message: `Row ${index} rejected: ${reason}.` });
    };
    if (!raw || typeof raw !== 'object') return reject('not an object');
    if (!isValidDate(raw.date)) return reject(`invalid date ${JSON.stringify(raw.date)}`);
    if (typeof raw.service !== 'string' || raw.service.trim() === '') return reject('missing service');

    const service = raw.service.trim().toLowerCase();
    const repairedName = service !== raw.service;
    const requests = num(raw.requests);
    const errors = num(raw.errors);
    if (requests === null || requests < 0) return reject('requests is not a non-negative number');
    if (errors === null || errors < 0) return reject('errors is not a non-negative number');
    if (errors > requests) return reject('errors exceed requests');

    let p95 = num(raw.p95_ms);
    if (p95 === null || p95 < 0) {
      p95 = null;
      stats.nullLatency += 1;
      issues.push({
        type: 'null-latency', date: raw.date, service,
        message: `${service} on ${raw.date} has no p95 latency; excluded from latency averages, kept for traffic/error totals.`,
      });
    }

    let cost = num(raw.cost_usd);
    if (cost === null || cost < 0) {
      issues.push({
        type: 'invalid-cost', date: raw.date, service,
        message: `${service} on ${raw.date} has cost_usd=${JSON.stringify(raw.cost_usd)}; treated as unknown and excluded from cost totals rather than netting a negative against spend.`,
      });
      cost = null;
      stats.invalidCost += 1;
    }

    const row = {
      date: raw.date,
      service,
      region: typeof raw.region === 'string' ? raw.region : 'unknown',
      requests, errors, p95_ms: p95, cost_usd: cost,
    };
    const key = `${row.date}|${row.service}`;
    const existing = byKey.get(key);
    if (existing) {
      if (sameMetrics(existing, row)) {
        stats.exactDuplicatesDropped += 1;
        issues.push({
          type: 'exact-duplicate', date: row.date, service,
          message: `Exact duplicate of ${service} on ${row.date} dropped (counting it twice would inflate traffic and cost).`,
        });
      } else {
        stats.conflictingDuplicatesQuarantined += 1;
        issues.push({
          type: 'conflicting-duplicate', date: row.date, service,
          message: `Conflicting second row for ${service} on ${row.date} quarantined (kept requests=${existing.requests}, excluded requests=${row.requests}). Not merged or reassigned without evidence.`,
        });
      }
      return;
    }
    if (repairedName) {
      stats.serviceNamesRepaired += 1;
      issues.push({
        type: 'name-repaired', date: row.date, service,
        message: `Service name ${JSON.stringify(raw.service)} normalised to "${service}" on ${row.date}.`,
      });
    }
    byKey.set(key, row);
    rows.push(row);
  });

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  stats.keptRows = rows.length;

  const services = [...new Set(rows.map((r) => r.service))].sort();
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  const dateRange = dates.length ? { from: dates[0], to: dates[dates.length - 1], days: dates.length } : null;

  // Missing service-days + suspected mislabels (a quarantined conflict on a
  // date where another service has no row at all).
  const present = new Set(rows.map((r) => `${r.date}|${r.service}`));
  for (const date of dates) {
    for (const service of services) {
      if (!present.has(`${date}|${service}`)) {
        stats.missingServiceDays += 1;
        const conflict = issues.find((i) => i.type === 'conflicting-duplicate' && i.date === date);
        issues.push({
          type: 'missing-day', date, service,
          message: `No row for ${service} on ${date}; shown as a gap, not interpolated.` +
            (conflict ? ` Note: a conflicting ${conflict.service} row exists that day, so this may be a mislabelled ${service} row — flagged for the data owner, not reassigned.` : ''),
        });
      }
    }
  }

  return { rows, quality: { stats, issues, services, dateRange } };
}

  // ---- lib/analytics.js (inlined verbatim, minus module.exports) ----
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
})();
