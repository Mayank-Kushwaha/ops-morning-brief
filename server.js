'use strict';
/**
 * Ops Morning Brief — zero-dependency Node server.
 * One command: `npm start` (or `node server.js`), then open the printed URL.
 *
 * API:
 *   GET /api/meta                 services, date range, data-quality report
 *   GET /api/summary?service=&from=&to=&q=
 *                                 KPIs vs prior period, daily series, per-service health
 *   GET /api/rows?service=&from=&to=&q=   normalised rows behind the numbers
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { normalise, isValidDate } = require('./lib/normalise');
const { filterRows, dailySeries, comparePeriods, serviceHealth } = require('./lib/analytics');

const PORT = process.env.PORT || 3000;
const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'service-usage.json'), 'utf8'));
const { rows, quality } = normalise(raw);
const allDates = [...new Set(rows.map((r) => r.date))].sort();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parseQuery(url) {
  const service = url.searchParams.get('service') || 'all';
  const q = (url.searchParams.get('q') || '').slice(0, 80);
  let from = url.searchParams.get('from') || quality.dateRange.from;
  let to = url.searchParams.get('to') || quality.dateRange.to;
  if (!isValidDate(from)) from = quality.dateRange.from;
  if (!isValidDate(to)) to = quality.dateRange.to;
  if (from > to) [from, to] = [to, from];
  return { service, q, from, to };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/meta') {
      return sendJson(res, 200, { services: quality.services, dateRange: quality.dateRange, quality });
    }
    if (url.pathname === '/api/summary') {
      const params = parseQuery(url);
      const datesInRange = allDates.filter((d) => d >= params.from && d <= params.to);
      const filtered = filterRows(rows, params);
      return sendJson(res, 200, {
        params,
        ...comparePeriods(rows, params),
        series: dailySeries(filtered, datesInRange),
        health: serviceHealth(filterRows(rows, { service: params.service, q: params.q }), params),
      });
    }
    if (url.pathname === '/api/rows') {
      return sendJson(res, 200, { rows: filterRows(rows, parseQuery(url)) });
    }
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });

    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const filePath = path.join(__dirname, 'public', file);
    if (!filePath.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    return res.end(fs.readFileSync(filePath));
  } catch (err) {
    return sendJson(res, 500, { error: String(err && err.message || err) });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Ops Morning Brief: http://localhost:${PORT}`);
    console.log(`Loaded ${quality.stats.keptRows}/${quality.stats.inputRows} rows ` +
      `(${quality.stats.exactDuplicatesDropped} exact dup dropped, ` +
      `${quality.stats.conflictingDuplicatesQuarantined} conflict quarantined, ` +
      `${quality.stats.missingServiceDays} missing service-days).`);
  });
}
module.exports = server;
