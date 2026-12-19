'use strict';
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

module.exports = { normalise, isValidDate };
