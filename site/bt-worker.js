// In-browser walk-forward backtester (a port of scanner/backtest.py), run in a Web Worker so the page stays smooth.
// Every quarter each strategy picks weights from the previous 2 years of daily returns only, then holds them
// (drifting with prices) until the next quarter; 0.10% of traded value is charged. Metrics are out of sample.
// Optimizers: projected gradient descent on the capped simplex (sum = 1, 0 ≤ w ≤ cap), with analytic gradients.
"use strict";

const LOOKBACK = 504, MIN_OBS = 252, COST = 0.001, PREMIUM = 0.06, SHRINK = 0.5, STEP = 20, MAX = 100;
const STRATS = [["yours", "Your weights"], ["equal", "Equal weight"], ["inv_vol", "Inverse volatility"],
  ["min_vol", "Min volatility"], ["max_sharpe", "Max Sharpe"], ["max_sortino", "Max Sortino"],
  ["min_cvar", "Min CVaR"], ["max_calmar", "Max Calmar"], ["resampled", "Monte Carlo (resampled)"]];
const VALID = /^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$/;

let INDEX = null;
const PX = new Map();                                     // ticker → Float64Array of closes (NaN = no data)

async function getJSON(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}
async function loadIndex() {
  if (!INDEX) INDEX = await getJSON("data/px/_index.json");
  return INDEX;
}
async function loadPrices(tickers) {
  const need = tickers.filter((t) => !PX.has(t));
  for (let i = 0; i < need.length; i += 12) {             // a dozen downloads at a time
    await Promise.all(need.slice(i, i + 12).map(async (t) => {
      const arr = await getJSON(`data/px/${encodeURIComponent(t)}.json`);
      PX.set(t, Float64Array.from(arr, (v) => (typeof v === "number" && isFinite(v) ? v : NaN)));
    }));
  }
}

// ---------------------------------------------------------------- linear algebra helpers
function covariance(W, T, n) {                            // W row-major T×n → annualized, shrunk n×n
  const mean = new Float64Array(n);
  for (let t = 0; t < T; t++) for (let j = 0; j < n; j++) mean[j] += W[t * n + j];
  for (let j = 0; j < n; j++) mean[j] /= T;
  const C = new Float64Array(n * n);
  const x = new Float64Array(n);
  for (let t = 0; t < T; t++) {
    for (let j = 0; j < n; j++) x[j] = W[t * n + j] - mean[j];
    for (let a = 0; a < n; a++) { const xa = x[a]; if (xa === 0) continue; const row = a * n; for (let b = a; b < n; b++) C[row + b] += xa * x[b]; }
  }
  const k = 252 / (T - 1);
  for (let a = 0; a < n; a++) for (let b = a; b < n; b++) { const v = C[a * n + b] * k * (a === b ? 1 : 0.9); C[a * n + b] = v; C[b * n + a] = v; }
  return { C, mean };
}
const matvec = (C, w, n) => { const out = new Float64Array(n); for (let a = 0; a < n; a++) { let s = 0; const r = a * n; for (let b = 0; b < n; b++) s += C[r + b] * w[b]; out[a] = s; } return out; };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function portRets(W, T, n, w) { const r = new Float64Array(T); for (let t = 0; t < T; t++) { let s = 0; const o = t * n; for (let j = 0; j < n; j++) s += W[o + j] * w[j]; r[t] = s; } return r; }

function project(v, cap) {                                // Euclidean projection onto {sum w = 1, 0 ≤ w ≤ cap}
  let lo = Math.min(...v) - cap - 1, hi = Math.max(...v) + 1;
  const w = new Float64Array(v.length);
  for (let it = 0; it < 60; it++) {
    const tau = (lo + hi) / 2;
    let s = 0;
    for (let i = 0; i < v.length; i++) s += Math.min(cap, Math.max(0, v[i] - tau));
    if (s > 1) lo = tau; else hi = tau;
  }
  const tau = (lo + hi) / 2;
  let s = 0;
  for (let i = 0; i < v.length; i++) { w[i] = Math.min(cap, Math.max(0, v[i] - tau)); s += w[i]; }
  for (let i = 0; i < w.length; i++) w[i] /= s;
  return w;
}
function minimize(fg, x0, cap, iters = 250) {             // projected gradient with backtracking (keeps the best point)
  let x = project(x0, cap), [f, g] = fg(x), step = 0.05, best = x, fbest = f;
  for (let it = 0; it < iters; it++) {
    let moved = false;
    for (let tries = 0; tries < 20; tries++) {
      const y = project(x.map((xi, i) => xi - step * g[i]), cap);
      const [fy, gy] = fg(y);
      if (fy <= f - 1e-10 || !isFinite(f)) { x = y; f = fy; g = gy; step *= 1.3; moved = true; break; }
      step *= 0.5;
    }
    if (f < fbest) { fbest = f; best = x; }
    if (!moved || step < 1e-12) break;
  }
  return best;
}
function capWeights(w, cap) {
  w = Float64Array.from(w, (v) => Math.max(0, v)); let s = w.reduce((a, b) => a + b, 0); w = w.map((v) => v / s);
  for (let it = 0; it < 50; it++) {
    let excess = 0, freeSum = 0;
    for (let i = 0; i < w.length; i++) if (w[i] > cap) { excess += w[i] - cap; w[i] = cap; }
    if (excess < 1e-12) break;
    for (let i = 0; i < w.length; i++) if (w[i] < cap) freeSum += w[i];
    for (let i = 0; i < w.length; i++) if (w[i] < cap) w[i] += freeSum > 0 ? excess * w[i] / freeSum : 0;
  }
  s = w.reduce((a, b) => a + b, 0); return w.map((v) => v / s);
}

// ---------------------------------------------------------------- strategies
function strategies(W, T, n, names, spyW, rf, cap, user, seed) {
  const { C, mean } = covariance(W, T, n);
  let sm = 0; for (let t = 0; t < T; t++) sm += spyW[t]; sm /= T;
  let vm = 0; for (let t = 0; t < T; t++) vm += (spyW[t] - sm) ** 2; vm /= T - 1;
  const beta = new Float64Array(n);
  for (let j = 0; j < n; j++) { let c = 0; for (let t = 0; t < T; t++) c += (W[t * n + j] - mean[j]) * (spyW[t] - sm); beta[j] = c / (T - 1) / vm; }
  const muOf = (m) => Float64Array.from(m, (v, j) => SHRINK * Math.min(0.8, Math.max(-0.8, v * 252)) + (1 - SHRINK) * (rf + beta[j] * PREMIUM));
  const mu = muOf(mean);
  const sd = Float64Array.from({ length: n }, (_, j) => Math.sqrt(C[j * n + j]));
  const out = { equal: new Float64Array(n).fill(1 / n), inv_vol: capWeights(sd.map((s) => 1 / Math.max(s, 1e-4)), cap) };
  if (user) {
    const u = Float64Array.from(names, (t) => user[t] || 0); const s = u.reduce((a, b) => a + b, 0);
    if (s > 0) out.yours = u.map((v) => v / s);
  }
  const x0 = out.inv_vol;
  out.min_vol = minimize((w) => { const Cw = matvec(C, w, n); return [dot(w, Cw), Cw.map((v) => 2 * v)]; }, x0, cap);
  const sharpeFG = (Cm, m) => (w) => {
    const Cw = matvec(Cm, w, n), v = Math.sqrt(dot(w, Cw)), ex = dot(w, m) - rf;
    return [-ex / v, Float64Array.from(m, (mi, i) => -(mi * v - ex * Cw[i] / v) / (v * v))];
  };
  out.max_sharpe = minimize(sharpeFG(C, mu), x0, cap);
  out.max_sortino = minimize((w) => {
    const r = portRets(W, T, n, w); let ss = 0; for (let t = 0; t < T; t++) if (r[t] < 0) ss += r[t] * r[t];
    const D = Math.sqrt(ss / T) + 1e-12, dd = D * Math.sqrt(252), ex = dot(w, mu) - rf;
    const g = new Float64Array(n);
    for (let t = 0; t < T; t++) if (r[t] < 0) { const o = t * n; for (let j = 0; j < n; j++) g[j] += W[o + j] * r[t]; }
    const k = Math.sqrt(252) / (T * D);
    return [-ex / dd, Float64Array.from(mu, (m, j) => -(m * dd - ex * g[j] * k) / (dd * dd))];
  }, x0, cap);
  const kTail = Math.max(1, Math.ceil(0.05 * T));
  out.min_cvar = minimize((w) => {                         // average of the worst 5% of days (a convex function)
    const r = portRets(W, T, n, w), idx = Array.from(r.keys()).sort((a, b) => r[a] - r[b]).slice(0, kTail);
    let f = 0; const g = new Float64Array(n);
    for (const t of idx) { f -= r[t]; const o = t * n; for (let j = 0; j < n; j++) g[j] -= W[o + j]; }
    return [f / kTail, g.map((v) => v / kTail)];
  }, out.min_vol, cap, 150);
  out.max_calmar = minimize((w) => {                       // return / max drawdown; gradient through the worst drop
    const r = portRets(W, T, n, w); let g = 1, peak = 1, pk = -1, best = 0, p0 = -1, q0 = -1;
    for (let t = 0; t < T; t++) { g *= 1 + r[t]; if (g > peak) { peak = g; pk = t; } const d = 1 - g / peak; if (d > best) { best = d; p0 = pk; q0 = t; } }
    const ex = dot(w, mu), grad = new Float64Array(n);
    if (best < 0.02) return [-ex / 0.02, mu.map((m) => -m / 0.02)];
    const ratio = 1 - best, dmdd = new Float64Array(n);
    for (let t = p0 + 1; t <= q0; t++) { const o = t * n, den = 1 + r[t]; for (let j = 0; j < n; j++) dmdd[j] -= ratio * W[o + j] / den; }
    for (let j = 0; j < n; j++) grad[j] = -(mu[j] * best - ex * dmdd[j]) / (best * best);
    return [-ex / best, grad];
  }, out.min_vol, cap, 150);
  // Monte Carlo: max Sharpe on block-bootstrapped versions of the window, weights averaged (Michaud-style)
  let state = seed >>> 0 || 1;
  const rand = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
  const draws = n <= 40 ? 20 : 10, block = 21, acc = new Float64Array(n), Wb = new Float64Array(T * n);
  for (let d = 0; d < draws; d++) {
    for (let t0 = 0; t0 < T; t0 += block) {
      const s = Math.floor(rand() * (T - block));
      for (let k = 0; k < block && t0 + k < T; k++) Wb.set(W.subarray((s + k) * n, (s + k + 1) * n), (t0 + k) * n);
    }
    const cb = covariance(Wb, T, n);
    const wr = minimize(sharpeFG(cb.C, muOf(cb.mean)), x0, cap, 150);
    for (let j = 0; j < n; j++) acc[j] += wr[j];
  }
  const sa = acc.reduce((a, b) => a + b, 0);
  out.resampled = acc.map((v) => v / sa);
  return out;
}

// ---------------------------------------------------------------- metrics (same definitions as backtest.py)
function metrics(r, s, rf, hhi, turnover) {
  const n = r.length, mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const std = (a) => { const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1)); };
  const prod = (a) => a.reduce((x, y) => x * (1 + y), 1);
  const ann = prod(r) ** (252 / n) - 1, vol = std(r) * Math.sqrt(252);
  const down = Math.sqrt(mean(r.map((x) => Math.min(x, 0) ** 2))) * Math.sqrt(252);
  let g = 1, peak = 1, mdd = 0, painSum = 0;
  for (const x of r) { g *= 1 + x; peak = Math.max(peak, g); const d = g / peak - 1; mdd = Math.min(mdd, d); painSum -= d; }
  const sorted = [...r].sort((a, b) => a - b), qi = 0.05 * (n - 1), q = sorted[Math.floor(qi)] + (sorted[Math.ceil(qi)] - sorted[Math.floor(qi)]) * (qi % 1);
  const tail = r.filter((x) => x <= q);
  const mr = mean(r), ms = mean(s);
  let cv = 0, vs = 0; for (let i = 0; i < n; i++) { cv += (r[i] - mr) * (s[i] - ms); vs += (s[i] - ms) ** 2; }
  const beta = cv / vs, sAnn = prod(s) ** (252 / n) - 1;
  const gains = r.reduce((a, x) => a + Math.max(x, 0), 0), losses = r.reduce((a, x) => a + Math.max(-x, 0), 0);
  const pain = painSum / n, sdr = std(r);
  const skew = (n / ((n - 1) * (n - 2))) * r.reduce((a, x) => a + ((x - mr) / sdr) ** 3, 0);
  const kurt = (n * (n + 1) / ((n - 1) * (n - 2) * (n - 3))) * r.reduce((a, x) => a + ((x - mr) / sdr) ** 4, 0) - 3 * (n - 1) ** 2 / ((n - 2) * (n - 3));
  const rd = (x, k = 4) => (x == null || !isFinite(x) ? null : +x.toFixed(k));
  return {
    ann_return: rd(ann), volatility: rd(vol), sharpe: rd(vol ? (ann - rf) / vol : null, 3), sortino: rd(down ? (ann - rf) / down : null, 3),
    calmar: rd(mdd < 0 ? ann / -mdd : null, 3), max_drawdown: rd(mdd), var95: rd(-q), cvar95: rd(-mean(tail)),
    beta: rd(beta, 3), alpha: rd(ann - (rf + beta * (sAnn - rf))), hhi: rd(hhi), eff_n: hhi ? rd(1 / hhi, 1) : null,
    omega: rd(losses ? gains / losses : null, 3), pain_ratio: rd(pain ? (ann - rf) / pain : null, 3),
    skew: rd(skew, 3), excess_kurtosis: rd(kurt, 3), turnover: rd(turnover, 3),
  };
}

// ---------------------------------------------------------------- walk-forward
function walk(tickers, user, idx, onStep) {
  const dates = idx.dates, D = dates.length, n0 = tickers.length;
  const close = tickers.map((t) => PX.get(t)), spyC = PX.get("SPY");
  const R = new Float64Array(D * n0).fill(NaN), spyR = new Float64Array(D);
  for (let t = 1; t < D; t++) {
    for (let j = 0; j < n0; j++) { const a = close[j][t - 1], b = close[j][t]; R[t * n0 + j] = a > 0 && b > 0 ? b / a - 1 : NaN; }
    spyR[t] = spyC[t - 1] > 0 && spyC[t] > 0 ? spyC[t] / spyC[t - 1] - 1 : 0;
  }
  const qOf = (d) => +d.slice(0, 4) * 4 + Math.floor((+d.slice(5, 7) - 1) / 3);
  const reb = [];
  for (let i = LOOKBACK + 1; i < D; i++) if (i === LOOKBACK + 1 || qOf(dates[i]) !== qOf(dates[i - 1])) reb.push(i);
  if (!reb.length) return null;
  const keys = STRATS.map((s) => s[0]);
  const daily = Object.fromEntries(keys.map((k) => [k, new Float64Array(D)]));
  const held = Object.fromEntries(keys.map((k) => [k, new Float64Array(n0)]));
  const hhi = Object.fromEntries(keys.map((k) => [k, []])), turn = Object.fromEntries(keys.map((k) => [k, 0]));
  const active = new Set();
  const windowFor = (i, elig) => {
    const T = LOOKBACK, n = elig.length, W = new Float64Array(T * n), S = new Float64Array(T);
    for (let t = 0; t < T; t++) {
      const row = i - LOOKBACK + t; S[t] = spyR[row];
      for (let j = 0; j < n; j++) { const v = R[row * n0 + elig[j]]; W[t * n + j] = isNaN(v) ? 0 : v; }
    }
    return { W, S, T, n };
  };
  const eligible = (i) => {
    const out = [];
    for (let j = 0; j < n0; j++) {
      let c = 0; for (let t = i - LOOKBACK; t < i; t++) if (!isNaN(R[t * n0 + j])) c++;
      if (c >= MIN_OBS && close[j][i - 1] > 0) out.push(j);
    }
    return out;
  };
  for (let k = 0; k < reb.length; k++) {
    const i = reb[k], end = k + 1 < reb.length ? reb[k + 1] : D;
    const elig = eligible(i);
    if (elig.length < 5) continue;
    const { W, S, T, n } = windowFor(i, elig);
    const cap = Math.min(0.25, Math.max(0.05, 3 / n));
    const ws = strategies(W, T, n, elig.map((j) => tickers[j]), S, idx.rf[i - 1] ?? 0.04, cap, user, i * 7919 + n);
    for (const [key, w] of Object.entries(ws)) {
      const nw = new Float64Array(n0); elig.forEach((j, a) => (nw[j] = w[a]));
      let traded = 0; for (let j = 0; j < n0; j++) traded += Math.abs(nw[j] - held[key][j]);
      const cost = active.has(key) ? COST * traded : COST;
      if (active.has(key)) turn[key] += traded;
      active.add(key);
      hhi[key].push(w.reduce((a, b) => a + b * b, 0));
      let cur = nw;
      for (let d = i; d < end; d++) {                       // weights drift with prices until the next quarter
        let pr = 0; for (let j = 0; j < n0; j++) { const v = R[d * n0 + j]; if (cur[j] && !isNaN(v)) pr += cur[j] * v; }
        daily[key][d] = pr - (d === i ? cost : 0);
        if (pr > -1) { const nx = new Float64Array(n0); for (let j = 0; j < n0; j++) { const v = R[d * n0 + j]; nx[j] = cur[j] * (1 + (isNaN(v) ? 0 : v)) / (1 + pr); } cur = nx; }
      }
      held[key] = cur;
    }
    onStep(k + 1, reb.length);
  }
  const start = reb[0], span = dates.slice(start), years = span.length / 252;
  const rfAvg = idx.rf.slice(start).reduce((a, b) => a + b, 0) / span.length;
  const s = Array.from(spyR.subarray(start));
  // weekly points (last trading day of each Saturday-to-Friday week) for the charts
  const wk = []; let lastKey = null;
  span.forEach((d, j) => { const dn = Math.floor(Date.parse(d + "T00:00:00Z") / 864e5), key = Math.floor((dn - 2) / 7); if (key !== lastKey) wk.push(j); else wk[wk.length - 1] = j; lastKey = key; });
  const curve = (r) => { const out = []; let g = 1; const at = new Set(wk); r.forEach((x, j) => { g *= 1 + x; if (at.has(j)) out.push(Math.round(g * 10000)); }); return out; };
  const res = { from: span[0], to: span[span.length - 1], rf: +rfAvg.toFixed(4), tickers, strategies: {}, dates: wk.map((j) => span[j]) };
  for (const [key, label] of STRATS) {
    if (!active.has(key)) continue;
    const r = Array.from(daily[key].subarray(start));
    res.strategies[key] = { label, metrics: metrics(r, s, rfAvg, hhi[key].length ? hhi[key].reduce((a, b) => a + b, 0) / hhi[key].length : null, years ? turn[key] / years : null), curve: curve(r) };
  }
  res.spy = { label: "S&P 500 (SPY)", metrics: metrics(s, s, rfAvg, null, null), curve: curve(s) };
  // what each strategy would hold today (latest 2 years)
  const elig = eligible(D);
  if (elig.length >= 5) {
    const { W, S, T, n } = windowFor(D, elig), cap = Math.min(0.25, Math.max(0.05, 3 / n));
    const now = strategies(W, T, n, elig.map((j) => tickers[j]), S, idx.rf[D - 1] ?? 0.04, cap, user, D * 7919 + n);
    for (const [key, w] of Object.entries(now)) {
      if (!res.strategies[key]) continue;
      const order = Array.from(w.keys()).sort((a, b) => w[b] - w[a]);
      res.strategies[key].today = order.filter((a) => w[a] >= 0.005).slice(0, 100).map((a) => [tickers[elig[a]], +w[a].toFixed(4)]);
      res.strategies[key].names_today = order.filter((a) => w[a] >= 0.005).length;
    }
  }
  return res;
}

self.onmessage = async (e) => {
  const { id, list } = e.data || {};
  try {
    const idx = await loadIndex();
    const tickers = [...new Set((list.tickers || []).map((t) => String(t).toUpperCase()))]
      .filter((t) => VALID.test(t) && idx.tickers[t] && t !== "SPY").slice(0, MAX);
    const missing = (list.tickers || []).filter((t) => !tickers.includes(String(t).toUpperCase()));
    if (tickers.length < 5) throw new Error("Add at least 5 stocks that the site has prices for.");
    const user = list.weights && Object.keys(list.weights).length ? list.weights : null;
    self.postMessage({ id, type: "progress", text: `Loading prices for ${tickers.length} stocks…` });
    await loadPrices([...tickers, "SPY"]);
    const sizes = [];
    for (let n = STEP; n - STEP < tickers.length && n <= MAX; n += STEP) sizes.push(Math.min(n, tickers.length));
    const results = {};
    for (const size of [...new Set(sizes)]) {
      results[size] = walk(tickers.slice(0, size), user, idx, (k, total) =>
        self.postMessage({ id, type: "progress", text: `Testing ${size} stocks: quarter ${k} of ${total}` }));
    }
    self.postMessage({ id, type: "done", results, missing, sizes: [...new Set(sizes)] });
  } catch (err) {
    self.postMessage({ id, type: "error", message: String(err && err.message || err) });
  }
};
