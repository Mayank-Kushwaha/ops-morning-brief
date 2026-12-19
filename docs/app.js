'use strict';
const $ = (id) => document.getElementById(id);
const fmtInt = (n) => n === null || n === undefined ? '—' : Math.round(n).toLocaleString('en-IN');
const fmtPct = (r) => r === null || r === undefined ? '—' : (r * 100).toFixed(2) + '%';
const fmtUsd = (n) => n === null || n === undefined ? '—' : '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Inline SVG sparkline; nulls break the line (missing data is a gap, not a zero). */
function sparkline(values, colour, w = 190, h = 36) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => v !== null && v !== undefined);
  if (pts.length < 2) return '<span class="hint">not enough data</span>';
  const max = Math.max(...pts.map(([, v]) => v)), min = Math.min(...pts.map(([, v]) => v));
  const x = (i) => (i / (values.length - 1)) * (w - 6) + 3;
  const y = (v) => max === min ? h / 2 : h - 4 - ((v - min) / (max - min)) * (h - 8);
  let d = '', pen = false;
  values.forEach((v, i) => {
    if (v === null || v === undefined) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
    pen = true;
  });
  const [li, lv] = pts[pts.length - 1];
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true" preserveAspectRatio="none">` +
    `<path d="${d.trim()}" fill="none" stroke="${colour}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${x(li).toFixed(1)}" cy="${y(lv).toFixed(1)}" r="2.6" fill="${colour}"/></svg>`;
}

function deltaHtml(delta, priorRange, invert) {
  if (delta === null || delta === undefined || !priorRange) return '<span class="neutral">no prior period in data</span>';
  const pct = (delta * 100).toFixed(1);
  const bad = invert ? delta < 0 : delta > 0;
  const cls = Math.abs(delta) < 0.005 ? 'neutral' : bad ? 'up-bad' : 'down-good';
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '■';
  return `<span class="${cls}">${arrow} ${pct}%</span> vs ${priorRange.from} → ${priorRange.to}`;
}

function renderAttention(health, hasData) {
  if (!hasData) {
    $('attention').innerHTML = '<div class="empty"><strong>Nothing matches these filters.</strong> Widen the date range or clear the search.</div>';
    return;
  }
  const bad = health.filter((h) => h.worsening);
  $('attention').innerHTML = bad.length
    ? bad.map((h) => `<div class="alert"><strong>Needs attention: ${esc(h.service)}</strong> — ${esc(h.reasons.join('; '))}. Start here this morning.</div>`).join('')
    : '<div class="ok"><strong>All quiet.</strong> No service is worsening on error rate or latency in this range.</div>';
}

function renderKpis(data) {
  const c = data.current, s = data.series;
  const cards = [
    { cls: 'metric-requests', label: 'Requests', value: fmtInt(c.requests), delta: deltaHtml(data.deltas.requests, data.priorRange, true), spark: sparkline(s.map((d) => d.requests), '#60a5fa') },
    { cls: 'metric-errors', label: 'Error rate', value: c.rows ? fmtPct(c.errorRate) : '—', delta: deltaHtml(data.deltas.errorRate, data.priorRange, false) + ` · ${fmtInt(c.errors)} errors`, spark: sparkline(s.map((d) => d.errorRate), '#fb7185') },
    { cls: 'metric-latency', label: 'Mean daily p95', value: c.avgP95Ms === null ? '—' : Math.round(c.avgP95Ms) + ' ms', delta: deltaHtml(data.deltas.avgP95Ms, data.priorRange, false), spark: sparkline(s.map((d) => d.avgP95Ms), '#f5a524') },
    { cls: 'metric-cost', label: 'Cost', value: c.rows ? fmtUsd(c.costUsd) : '—', delta: deltaHtml(data.deltas.costUsd, data.priorRange, false) + (c.costRowsExcluded ? ` · ${c.costRowsExcluded} invalid row(s) excluded` : ''), spark: sparkline(s.map((d) => d.costUsd), '#34d399') },
  ];
  $('kpis').innerHTML = cards.map((k) =>
    `<article class="card ${k.cls}"><div class="label">${k.label}</div><div class="value">${k.value}</div><div class="delta">${k.delta}</div>${k.spark}</article>`).join('');
}

/**
 * "Elevated since" for a worsening service: first date (after a 7-day baseline
 * at the start of the range) whose trailing 3-day error rate clears the same
 * thresholds the health flag uses (+0.15pp and +40% vs that baseline).
 * Returns null when the data does not support a clean date.
 */
function elevatedSince(service, rows, dates) {
  const byDate = new Map(rows.filter((r) => r.service === service).map((r) => [r.date, r]));
  const rate = (ds) => {
    let req = 0, err = 0;
    for (const d of ds) { const r = byDate.get(d); if (r) { req += r.requests; err += r.errors; } }
    return req ? err / req : null;
  };
  const baseline = rate(dates.slice(0, 7));
  if (baseline === null || dates.length < 10) return null;
  for (let i = 7; i < dates.length; i++) {
    const r = rate(dates.slice(i - 2, i + 1));
    if (r !== null && (r - baseline) * 100 >= 0.15 && r >= baseline * 1.4) return dates[i - 2];
  }
  return null;
}

function renderChart(series, marker) {
  const w = 1080, h = 232, pad = 36, top = 30, bottom = h - 36;
  const vals = series.filter((d) => d.requests !== null);
  if (!vals.length) {
    $('chart').innerHTML = '<p class="emptyState"><b>No data in this range.</b><br>Try a wider date range or clear the filters.</p>';
    return;
  }
  const maxReq = Math.max(...vals.map((d) => d.requests));
  const maxErr = Math.max(...vals.map((d) => d.errorRate || 0), 0.001);
  const bw = (w - pad * 2) / series.length;
  const cx = (i) => pad + i * bw + bw / 2;
  const grid = [0.25, 0.5, 0.75, 1].map((f) => {
    const y = bottom - f * (bottom - top);
    return `<line x1="${pad}" x2="${w - pad}" y1="${y}" y2="${y}" stroke="#1d2836" stroke-width="1"/>`;
  }).join('');
  const bars = series.map((d, i) => {
    if (d.requests === null) return `<text x="${cx(i)}" y="${bottom - 6}" fill="#f5a524" font-size="11" text-anchor="middle">gap</text>`;
    const bh = (d.requests / maxReq) * (bottom - top);
    return `<rect x="${pad + i * bw + 1}" y="${bottom - bh}" width="${Math.max(bw - 2, 1)}" height="${bh}" rx="2" fill="#2e4d73"><title>${d.date}: ${fmtInt(d.requests)} requests, ${fmtPct(d.errorRate)} errors</title></rect>`;
  }).join('');
  const pts = series.map((d, i) => d.errorRate === null ? null :
    `${cx(i)},${bottom - (d.errorRate / maxErr) * (bottom - top)}`).filter(Boolean).join(' ');
  const peak = series.reduce((a, d, i) => (d.errorRate !== null && (a === null || d.errorRate > series[a].errorRate) ? i : a), null);
  const peakDot = peak === null ? '' :
    `<circle cx="${cx(peak)}" cy="${bottom - (series[peak].errorRate / maxErr) * (bottom - top)}" r="3.5" fill="#fb7185"><title>${series[peak].date}: error rate peaks at ${fmtPct(series[peak].errorRate)}</title></circle>`;
  let markerSvg = '';
  if (marker) {
    const i = series.findIndex((d) => d.date === marker.date);
    if (i >= 0) {
      const anchor = i > series.length * 0.62 ? 'end' : 'start';
      const tx = anchor === 'end' ? cx(i) - 6 : cx(i) + 6;
      markerSvg = `<line x1="${cx(i)}" x2="${cx(i)}" y1="${top - 6}" y2="${bottom}" stroke="#fb7185" stroke-width="1.5" stroke-dasharray="5 4"/>` +
        `<text x="${tx}" y="${top + 4}" fill="#fda4af" font-size="12" font-weight="600" text-anchor="${anchor}">${esc(marker.service)} error rate elevated since ~${marker.date}</text>`;
    }
  }
  $('chart').innerHTML =
    `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="Daily requests and error rate">
       ${grid}${bars}${markerSvg}
       <polyline points="${pts}" fill="none" stroke="#fb7185" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${peakDot}
       <text x="${pad}" y="16" fill="#9fb0c3" font-size="12">peak ${fmtInt(maxReq)} req/day · error-rate line peaks at ${fmtPct(maxErr)}</text>
       <text x="${pad}" y="${h - 10}" fill="#72869c" font-size="12">${series[0].date}</text>
       <text x="${w - pad}" y="${h - 10}" fill="#72869c" font-size="12" text-anchor="end">${series[series.length - 1].date}</text>
     </svg>`;
}

/** Daily error-rate series per service, derived from /api/rows. */
function serviceSparks(rows, dates) {
  const byService = new Map();
  for (const r of rows) {
    if (!byService.has(r.service)) byService.set(r.service, new Map());
    byService.get(r.service).set(r.date, r.requests ? r.errors / r.requests : null);
  }
  const out = new Map();
  for (const [service, byDate] of byService) {
    out.set(service, dates.map((d) => byDate.has(d) ? byDate.get(d) : null));
  }
  return out;
}

const sortKeys = {
  service: (h) => h.service,
  region: (h) => h.region,
  requests: (h) => h.total.requests,
  errorRate: (h) => h.total.errorRate,
  last7: (h) => h.last7.errorRate,
  prev7: (h) => h.prev7 ? h.prev7.errorRate : null,
  avgP95Ms: (h) => h.total.avgP95Ms,
  costUsd: (h) => h.total.costUsd,
  status: (h) => h.worsening ? 1 : 0,
};
let sortState = { key: null, dir: 1 }; // null = API order (worsening first)
let lastHealth = [], lastSparks = new Map();

function renderHealth() {
  let health = lastHealth;
  if (sortState.key) {
    const get = sortKeys[sortState.key];
    health = [...health].sort((a, b) => {
      const va = get(a), vb = get(b);
      if (va === null || va === undefined) return 1;  // missing values sink, either direction
      if (vb === null || vb === undefined) return -1;
      const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return cmp * sortState.dir || a.service.localeCompare(b.service);
    });
  }
  for (const th of document.querySelectorAll('#health thead th[data-key]')) {
    if (th.dataset.key === sortState.key) th.setAttribute('aria-sort', sortState.dir === 1 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  }
  document.querySelector('#health tbody').innerHTML = health.map((h) => `<tr class="${h.worsening ? 'worsening' : ''}">
    <td><span class="svc">${esc(h.service)}</span></td><td><span class="region">${esc(h.region)}</span></td>
    <td class="spark" title="Daily error rate, selected range">${sparkline(lastSparks.get(h.service) || [], h.worsening ? '#fb7185' : '#5b8db8', 92, 26)}</td>
    <td>${fmtInt(h.total.requests)}</td><td>${fmtPct(h.total.errorRate)}</td>
    <td>${fmtPct(h.last7.errorRate)}</td><td>${h.prev7 ? fmtPct(h.prev7.errorRate) : '—'}</td>
    <td>${h.total.avgP95Ms === null ? '—' : Math.round(h.total.avgP95Ms) + ' ms'}</td>
    <td>${fmtUsd(h.total.costUsd)}</td>
    <td>${h.worsening ? '<span class="badge bad">worsening</span>' : '<span class="badge good">stable</span>'}</td></tr>`).join('')
    || '<tr><td class="emptyCell" colspan="10">No services match these filters.</td></tr>';
}

function renderQuality(quality) {
  const s = quality.stats;
  const chips = [
    ['rows kept', `${s.keptRows}/${s.inputRows}`, false],
    ['exact duplicates dropped', s.exactDuplicatesDropped, s.exactDuplicatesDropped > 0],
    ['conflicts quarantined', s.conflictingDuplicatesQuarantined, s.conflictingDuplicatesQuarantined > 0],
    ['names repaired', s.serviceNamesRepaired, s.serviceNamesRepaired > 0],
    ['null latency', s.nullLatency, s.nullLatency > 0],
    ['invalid cost', s.invalidCost, s.invalidCost > 0],
    ['missing service-days', s.missingServiceDays, s.missingServiceDays > 0],
    ['rejected', s.rejectedRows, s.rejectedRows > 0],
  ];
  $('qualityStats').innerHTML = chips.map(([k, v, flag]) =>
    `<span${flag ? ' class="flag"' : ''}>${k}: <b>${v}</b></span>`).join('');
  $('qualityIssues').innerHTML = quality.issues.map((i) => `<li>${esc(i.message)}</li>`).join('')
    || '<li>No issues found.</li>';
}

let meta = null, loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  const params = new URLSearchParams({
    service: $('service').value, q: $('q').value, from: $('from').value, to: $('to').value,
  });
  document.body.classList.add('is-loading');
  $('loading').hidden = false;
  try {
    const [data, rowsData] = await Promise.all([
      fetch('/api/summary?' + params).then((r) => r.json()),
      fetch('/api/rows?' + params).then((r) => r.json()),
    ]);
    if (seq !== loadSeq) return; // a newer filter change superseded this response
    const dates = data.series.map((d) => d.date);
    $('rangeLabel').textContent =
      `${data.params.from} → ${data.params.to} · ${data.current.rows} service-days · compared with the equal-length period before it`;
    renderAttention(data.health, data.current.rows > 0);
    renderKpis(data);
    const worst = data.health.find((h) => h.worsening);
    const since = worst ? elevatedSince(worst.service, rowsData.rows, dates) : null;
    renderChart(data.series, since ? { service: worst.service, date: since } : null);
    lastHealth = data.health;
    lastSparks = serviceSparks(rowsData.rows, dates);
    renderHealth();
  } finally {
    if (seq === loadSeq) {
      document.body.classList.remove('is-loading');
      $('loading').hidden = true;
    }
  }
}

async function init() {
  meta = await (await fetch('/api/meta')).json();
  for (const s of meta.services) $('service').insertAdjacentHTML('beforeend', `<option>${esc(s)}</option>`);
  $('from').value = meta.dateRange.from;
  $('to').value = meta.dateRange.to;
  $('from').min = $('to').min = meta.dateRange.from;
  $('from').max = $('to').max = meta.dateRange.to;
  renderQuality(meta.quality);
  for (const id of ['service', 'from', 'to']) $(id).addEventListener('change', load);
  let t; $('q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 250); });
  $('reset').addEventListener('click', () => {
    $('service').value = 'all'; $('q').value = '';
    $('from').value = meta.dateRange.from; $('to').value = meta.dateRange.to; load();
  });
  for (const th of document.querySelectorAll('#health thead th[data-key]')) {
    th.querySelector('button').addEventListener('click', () => {
      const key = th.dataset.key;
      sortState = sortState.key === key
        ? { key, dir: -sortState.dir }
        : { key, dir: key === 'service' || key === 'region' ? 1 : -1 };
      renderHealth();
    });
  }
  await load();
}
init().catch((e) => { $('attention').innerHTML = `<div class="alert"><strong>Failed to load:</strong> ${esc(e.message)}</div>`; });
