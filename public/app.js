'use strict';
const $ = (id) => document.getElementById(id);
const fmtInt = (n) => n === null || n === undefined ? '—' : Math.round(n).toLocaleString('en-IN');
const fmtPct = (r) => r === null || r === undefined ? '—' : (r * 100).toFixed(2) + '%';
const fmtUsd = (n) => n === null || n === undefined ? '—' : '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sparkline(values, colour) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => v !== null && v !== undefined);
  if (pts.length < 2) return '';
  const w = 190, h = 36, max = Math.max(...pts.map(([, v]) => v)), min = Math.min(...pts.map(([, v]) => v));
  const x = (i) => (i / (values.length - 1)) * (w - 4) + 2;
  const y = (v) => max === min ? h / 2 : h - 3 - ((v - min) / (max - min)) * (h - 6);
  const d = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return `<svg width="${w}" height="${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="${colour}" stroke-width="2"/></svg>`;
}

function deltaHtml(delta, priorRange, invert) {
  if (delta === null || delta === undefined || !priorRange) return '<span class="neutral">no prior period in data</span>';
  const pct = (delta * 100).toFixed(1);
  const bad = invert ? delta < 0 : delta > 0;
  const cls = Math.abs(delta) < 0.005 ? 'neutral' : bad ? 'up-bad' : 'down-good';
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '■';
  return `<span class="${cls}">${arrow} ${pct}%</span> vs ${priorRange.from} → ${priorRange.to}`;
}

function renderAttention(health) {
  const bad = health.filter((h) => h.worsening);
  $('attention').innerHTML = bad.length
    ? bad.map((h) => `<div class="alert"><strong>Needs attention: ${esc(h.service)}</strong> — ${esc(h.reasons.join('; '))}. Start here this morning.</div>`).join('')
    : '<div class="ok"><strong>All quiet.</strong> No service is worsening on error rate or latency in this range.</div>';
}

function renderKpis(data) {
  const c = data.current, s = data.series;
  const cards = [
    { label: 'Requests', value: fmtInt(c.requests), delta: deltaHtml(data.deltas.requests, data.priorRange, true), spark: sparkline(s.map((d) => d.requests), '#60a5fa') },
    { label: 'Error rate', value: fmtPct(c.errorRate), delta: deltaHtml(data.deltas.errorRate, data.priorRange, false) + ` · ${fmtInt(c.errors)} errors`, spark: sparkline(s.map((d) => d.errorRate), '#f87171') },
    { label: 'Mean daily p95', value: c.avgP95Ms === null ? '—' : Math.round(c.avgP95Ms) + ' ms', delta: deltaHtml(data.deltas.avgP95Ms, data.priorRange, false), spark: sparkline(s.map((d) => d.avgP95Ms), '#f59e0b') },
    { label: 'Cost', value: fmtUsd(c.costUsd), delta: deltaHtml(data.deltas.costUsd, data.priorRange, false) + (c.costRowsExcluded ? ` · ${c.costRowsExcluded} invalid row(s) excluded` : ''), spark: sparkline(s.map((d) => d.costUsd), '#34d399') },
  ];
  $('kpis').innerHTML = cards.map((k) =>
    `<article class="card"><div class="label">${k.label}</div><div class="value">${k.value}</div><div class="delta">${k.delta}</div>${k.spark}</article>`).join('');
}

function renderChart(series) {
  const w = 1080, h = 220, pad = 34;
  const vals = series.filter((d) => d.requests !== null);
  if (!vals.length) { $('chart').innerHTML = '<p class="sub">No data in this range.</p>'; return; }
  const maxReq = Math.max(...vals.map((d) => d.requests));
  const maxErr = Math.max(...vals.map((d) => d.errorRate || 0), 0.001);
  const bw = (w - pad * 2) / series.length;
  const bars = series.map((d, i) => {
    if (d.requests === null) return `<text x="${pad + i * bw + bw / 2}" y="${h - 22}" fill="#f59e0b" font-size="11" text-anchor="middle">gap</text>`;
    const bh = (d.requests / maxReq) * (h - 60);
    return `<rect x="${pad + i * bw + 1}" y="${h - 34 - bh}" width="${Math.max(bw - 2, 1)}" height="${bh}" fill="#2b4a6b"><title>${d.date}: ${fmtInt(d.requests)} requests, ${fmtPct(d.errorRate)} errors</title></rect>`;
  }).join('');
  const pts = series.map((d, i) => d.errorRate === null ? null :
    `${pad + i * bw + bw / 2},${h - 34 - (d.errorRate / maxErr) * (h - 60)}`).filter(Boolean).join(' ');
  $('chart').innerHTML =
    `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="Daily requests and error rate">
       ${bars}<polyline points="${pts}" fill="none" stroke="#f87171" stroke-width="2"/>
       <text x="${pad}" y="16" fill="#94a3b5" font-size="12">peak ${fmtInt(maxReq)} req/day · error-rate line peaks at ${fmtPct(maxErr)}</text>
       <text x="${pad}" y="${h - 8}" fill="#94a3b5" font-size="12">${series[0].date}</text>
       <text x="${w - pad}" y="${h - 8}" fill="#94a3b5" font-size="12" text-anchor="end">${series[series.length - 1].date}</text>
     </svg>`;
}

function renderHealth(health) {
  document.querySelector('#health tbody').innerHTML = health.map((h) => `<tr class="${h.worsening ? 'worsening' : ''}">
    <td><strong>${esc(h.service)}</strong></td><td>${esc(h.region)}</td>
    <td>${fmtInt(h.total.requests)}</td><td>${fmtPct(h.total.errorRate)}</td>
    <td>${fmtPct(h.last7.errorRate)}</td><td>${h.prev7 ? fmtPct(h.prev7.errorRate) : '—'}</td>
    <td>${h.total.avgP95Ms === null ? '—' : Math.round(h.total.avgP95Ms) + ' ms'}</td>
    <td>${fmtUsd(h.total.costUsd)}</td>
    <td>${h.worsening ? '<span class="badge bad">worsening</span>' : '<span class="badge good">stable</span>'}</td></tr>`).join('')
    || '<tr><td colspan="9">No services match.</td></tr>';
}

function renderQuality(quality) {
  const s = quality.stats;
  const chips = [
    ['rows kept', `${s.keptRows}/${s.inputRows}`],
    ['exact duplicates dropped', s.exactDuplicatesDropped],
    ['conflicts quarantined', s.conflictingDuplicatesQuarantined],
    ['names repaired', s.serviceNamesRepaired],
    ['null latency', s.nullLatency],
    ['invalid cost', s.invalidCost],
    ['missing service-days', s.missingServiceDays],
    ['rejected', s.rejectedRows],
  ];
  $('qualityStats').innerHTML = chips.map(([k, v]) => `<span>${k}: <b>${v}</b></span>`).join('');
  $('qualityIssues').innerHTML = quality.issues.map((i) => `<li>${esc(i.message)}</li>`).join('')
    || '<li>No issues found.</li>';
}

let meta = null;
async function load() {
  const params = new URLSearchParams({
    service: $('service').value, q: $('q').value, from: $('from').value, to: $('to').value,
  });
  const data = await (await fetch('/api/summary?' + params)).json();
  $('rangeLabel').textContent =
    `${data.params.from} → ${data.params.to} · ${data.current.rows} service-days · compared with the equal-length period before it`;
  renderAttention(data.health);
  renderKpis(data);
  renderChart(data.series);
  renderHealth(data.health);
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
  await load();
}
init().catch((e) => { $('attention').innerHTML = `<div class="alert"><strong>Failed to load:</strong> ${esc(e.message)}</div>`; });
