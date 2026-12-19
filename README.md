# Ops Morning Brief

The page an operations lead opens first: 30 days of usage data for 8 services,
turned into the few numbers that decide where the morning goes — with the
data's rough edges shown, not hidden.

## Run it (one command)

```bash
npm start
```

Then open http://localhost:3000. No dependencies to install (Node >= 18 only).
Tests: `npm test`.

**Live link:** the dashboard is also published via GitHub Pages (Settings →
Pages → deploy from the `main` branch, `/docs` folder). The `docs/` folder is
a static build of the same page: `docs/api-shim.js` intercepts the
`/api/*` fetches and computes the identical responses in the browser from
the bundled dataset, reusing the same `lib/` logic — so filters work with no
server running. `npm start` remains the one-command local/API version.

## What it shows

- **Needs attention first:** any service worsening on error rate or latency
  (last 7 days vs the 7 before), with the numbers, before anything else.
- **Four decision numbers:** requests, error rate, mean daily p95, cost —
  each with a 30-day sparkline and a delta vs the equal-length prior period
  (when the data has one; otherwise it says so instead of inventing a baseline).
- **Daily trend:** requests as bars, error rate as a line. Missing days are
  labelled gaps, never plotted as zeros.
- **Per-service table:** totals plus last-7d vs prior-7d error rate and a
  stable/worsening status.
- **Filters:** service, free-text search (service/region), and date range.
  Every number on the page recomputes from the API for the selected slice.
- **Data-quality panel:** every repair, quarantine, and gap, in plain words.

## API

| Endpoint | Returns |
| --- | --- |
| `GET /api/meta` | services, date range, full data-quality report |
| `GET /api/summary?service=&from=&to=&q=` | KPIs vs prior period, daily series, per-service health |
| `GET /api/rows?service=&from=&to=&q=` | the normalised rows behind the numbers |

## The data, and what I did with its rough edges

The feed has 241 rows for what should be 240 service-days (8 services x
30 days). Found and handled — all of it visible in the UI, none silently cleaned:

1. **Exact duplicate** — `payments-api` on 2026-10-12 appears twice, identical.
   Dropped one; counting both would inflate traffic and cost.
2. **Conflicting duplicate / suspected mislabel** — a second `payments-api`
   row on 2026-10-19 (written `Payments-API`) carries 588,035 requests and
   46 ms p95, which looks like `web-gateway` — and `web-gateway` is missing
   that exact day. I quarantined the conflicting row and flagged the
   suspicion, but did **not** reassign it to web-gateway: that's a guess
   about someone else's pipeline, and the gap is shown as a gap.
3. **Null latency x2** — `media-resize` 2026-10-05 and `auth-api` 2026-10-15
   have `p95_ms: null`. Kept for traffic/error totals, excluded from
   latency averages, counted in the UI.
4. **Negative cost** — `search` on 2026-10-09 has `cost_usd: -130.28`.
   Treated as unknown and excluded from cost totals rather than netting a
   negative against spend (if it's a credit, it deserves its own field).
5. **Missing service-day** — `web-gateway` 2026-10-19 (see #2). Shown as a
   gap in the chart, not interpolated.

Result: 239 of 241 rows kept.

The story the cleaned data tells: **`search` is degrading.** Its error rate
went 0.84% -> 2.70% and mean daily p95 331 ms -> 1,059 ms in the last
7 days vs the prior 7, on flat traffic — that's the first thing to look at,
and the dashboard leads with it. Everything else is broadly stable;
`reports` runs hot on latency (~960 ms mean daily p95) but isn't getting worse.

## Decisions worth noting

- **Worsening needs both signals:** error rate up >= 0.15 percentage points
  *and* >= 40% relative (or p95 up >= 50% and >= 50 ms), so a quiet service
  wobbling from 0.04% to 0.06% doesn't cry wolf. Both cases are unit-tested.
- **Latency is labelled honestly:** the feed has daily p95s, so the page shows
  the *mean of daily p95s*, not a pretend request-weighted p95.
- **Zero dependencies:** plain Node `http` server, hand-rolled SVG charts.
  One command runs it anywhere; nothing to install, nothing to break.
  The data layer (`lib/normalise.js`, `lib/analytics.js`) is pure functions,
  separated from I/O so it's testable and portable to a framework later.

## Tests

`npm test` — 12 tests over the normaliser (duplicates, conflicts, nulls,
negative cost, malformed rows, missing days, and the real dataset's known
rough edges) and the analytics (aggregation exclusions, gap handling,
prior-period comparison, worsening detection incl. the tiny-base case).

## What I'd change with more time

- Alert thresholds per service (an SLO-style error budget) instead of one
  global worsening rule, and a "since when" marker on the trend chart.
- A request-weighted latency if the feed ever carries histograms, plus
  cost-per-1k-requests to spot spend drifting from traffic.
- Persist the quarantine decisions so a data owner can confirm/reassign the
  suspected mislabelled row instead of it being re-flagged every load.
