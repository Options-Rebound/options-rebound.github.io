// Options Rebound: everything here runs in the browser from the JSON the scanner publishes.
"use strict";

const REPO = "Options-Rebound/options-rebound.github.io";
const RATE = 0.04;                     // risk-free rate for pricing
const IV_RALLY = -0.10, IV_SELLOFF = 0.20;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const fmt$ = (v, d = 0) => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v, d = 0) => (v > 0 ? "+" : "") + (v * 100).toFixed(d) + "%";
const pctPlain = (v) => (v * 100).toFixed(0) + "%";
const ratio = (v) => (v == null ? "—" : v.toFixed(2));
const mult = (x) => (x >= 10 ? x.toFixed(0) : x.toFixed(1)) + "x";
const cls = (v) => (v > 0.001 ? "up" : v < -0.001 ? "down" : "");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------- math
function ncdf(x) {                     // standard normal CDF (Abramowitz-Stegun 7.1.26)
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}
const npdf = (x) => 0.3989422804014327 * Math.exp(-x * x / 2);
function bs(type, S, K, T, iv) {
  if (T <= 0 || iv <= 0) return Math.max(type === "call" ? S - K : K - S, 0);
  const sq = iv * Math.sqrt(T), d1 = (Math.log(S / K) + (RATE + iv * iv / 2) * T) / sq, d2 = d1 - sq;
  return type === "call" ? S * ncdf(d1) - K * Math.exp(-RATE * T) * ncdf(d2) : K * Math.exp(-RATE * T) * ncdf(-d2) - S * ncdf(-d1);
}
function greeks(type, S, K, T, iv) {
  if (T <= 0 || iv <= 0) return { delta: 0, gamma: 0, theta: 0, vega: 0, itm: (type === "call" ? S > K : S < K) ? 1 : 0 };
  const sq = iv * Math.sqrt(T), d1 = (Math.log(S / K) + (RATE + iv * iv / 2) * T) / sq, d2 = d1 - sq;
  const disc = Math.exp(-RATE * T);
  const call = type === "call";
  const theta = (-S * npdf(d1) * iv / (2 * Math.sqrt(T)) - (call ? RATE * K * disc * ncdf(d2) : -RATE * K * disc * ncdf(-d2))) / 365;
  return { delta: call ? ncdf(d1) : ncdf(d1) - 1, gamma: npdf(d1) / (S * sq), theta, vega: S * npdf(d1) * Math.sqrt(T) / 100, itm: call ? ncdf(d2) : ncdf(-d2) };
}
const daysTo = (exp) => Math.max(0, (new Date(exp + "T21:00:00Z") - Date.now()) / 864e5);
// IV eases as the stock rallies and rises as it falls, gradually (full effect at a 20% move)
const ivAfter = (iv, move) => iv * (1 + (move > 0 ? IV_RALLY : IV_SELLOFF) * Math.min(1, Math.abs(move) / 0.2));
const pay = (c) => (c[2] > 0 ? c[2] : c[3]);            // what you pay: the ask (or last trade if no ask)

// ---------------------------------------------------------------- data
const state = { index: null, market: null, chains: {}, picks: [], target: 0.3, horizon: 60, budget: 1000, rank: "half" };

// How the board ranks: each choice picks every stock's best call AND orders the stocks (bigger key wins).
const RANKS = {
  half: { key: (r) => [r.half, r.full], note: "Ranked by what the call pays if the stock gets only <b>halfway</b> there, so long shots don't win." },
  balanced: { key: (r) => (r.full >= 2 ? [(r.half - 1) / Math.max(0.1, -r.flat), r.half] : [-Infinity]),
              note: "Ranked by <b>upside per unit of downside</b>: the gain if halfway divided by the loss if the stock goes nowhere, among calls that at least double on the full rebound." },
  full: { key: (r) => [r.full, r.half], note: "Ranked by the payoff if the stock makes the <b>full</b> rebound. Favors bolder, cheaper calls." },
  safe: { key: (r) => (r.half >= 1 ? [r.flat, r.half] : [-Infinity]), note: "Ranked by the <b>smallest loss if the stock goes nowhere</b>, among calls that at least break even halfway." },
  beaten: { key: (r) => [r.half, r.full], stock: (row) => [-row.s.below_ath], note: "Stocks ranked by <b>how far they are below their all-time high</b>; each one's call is its best halfway payoff." },
};
const better = (a, b) => { for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) return a[i] > b[i]; } return false; };
async function getJSON(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(u + " " + r.status); return r.json(); }
async function chain(t) { return (state.chains[t] ||= getJSON(`data/chains/${t}.json`)); }

// ---------------------------------------------------------------- rebound board
function targetPrice(s, target) { return target === "ath" ? s.ath : s.price * (1 + target); }

function bestCall(s, ch, { target, horizon, budget, rank = "half" }) {
  const S = s.price, St = targetPrice(s, target), Sh = S + (St - S) / 2, move = St / S - 1;
  // chance the stock is at least halfway there by the end of the window (lognormal, its own implied volatility)
  const sig = (s.atm_iv || s.hv || 0.4) * Math.sqrt(horizon / 365);
  const pHalf = 1 - ncdf((Math.log(Sh / S) + sig * sig / 2) / sig);
  const keyOf = RANKS[rank].key;
  let best = null, bestKey = null;
  for (const [exp, sides] of Object.entries(ch.chains)) {
    const dte = daysTo(exp);
    if (dte < horizon + 14) continue;                              // still has time left after the rebound
    const T = dte / 365, Th = (dte - horizon) / 365;
    for (const c of sides.calls) {
      const [K, bid, ask, last, iv, oi, vol] = c, cost = pay(c);
      if (!(cost > 0.05) || cost * 100 > budget || !(iv > 0.05) || (oi < 10 && vol < 5)) continue;
      if (bid > 0 && (ask - bid) / ask > 0.4) continue;           // too wide to trade sensibly
      if (K < S * 0.7 || K > St * 1.15) continue;
      const full = bs("call", St, K, Th, ivAfter(iv, move)) / cost;
      const half = bs("call", Sh, K, Th, ivAfter(iv, move / 2)) / cost;
      const flat = bs("call", S, K, Th, iv) / cost - 1;
      const dip = bs("call", S * 0.9, K, Th, ivAfter(iv, -0.1)) / cost - 1;
      const atAth = bs("call", s.ath, K, T, iv);
      const row = { s, exp, dte, K, cost, iv, oi, full, half, flat, dip, beaten: atAth > 0 ? 1 - cost / atAth : 0,
                    pHalf, ev: pHalf * half + (1 - pHalf) * (1 + flat) };
      const k = keyOf(row);
      if (k[0] !== -Infinity && (!best || better(k, bestKey))) { best = row; bestKey = k; }
    }
  }
  return best;
}

async function renderBoard() {
  const opts = { target: state.target, horizon: state.horizon, budget: state.budget, rank: state.rank };
  const R = RANKS[state.rank];
  $("#rankNote").innerHTML = R.note;
  const stockKey = (row) => (row.best ? (R.stock ? R.stock(row) : R.key(row.best)) : [-Infinity]);
  const stocks = state.index.stocks;
  const chains = await Promise.all(stocks.map((s) => chain(s.ticker).catch(() => null)));
  const NEAR = -0.10;                                   // within 10% of the all-time high: nothing to rebound from
  const rows = stocks.map((s, i) => ({ s, ch: chains[i], near: s.below_ath > NEAR, best: chains[i] ? bestCall(s, chains[i], opts) : null }))
    .sort((a, b) => (a.near - b.near) || (better(stockKey(a), stockKey(b)) ? -1 : better(stockKey(b), stockKey(a)) ? 1 : 0));
  state.rows = rows;
  const tname = state.target === "ath" ? "back to ATH" : pct(state.target);
  $("#boardTable").innerHTML = `<thead><tr><th></th><th class="l">Stock</th><th class="l">1 year</th><th>Below ATH</th><th>Beta</th><th class="l">Best call</th><th>Cost</th>
      <th title="Discount vs what this call would cost if the stock were at its all-time high today">Beaten down</th>
      <th>If halfway</th><th>If ${esc(tname)}</th><th>If flat</th><th>If -10%</th><th>Stock alone</th>
      <th title="What this stock did 6 and 12 months after past setups like today's (same distance below its high, same trend, same market fear). Historical odds, not a forecast.">History 6 / 12 mo</th></tr></thead><tbody>` +
    rows.map(({ s, best: b, near, ch }, i) => {
      const divider = near && (i === 0 || !rows[i - 1].near)
        ? `<tr class="divider"><td colspan="14">Near their all-time highs (within 10%): a big move here would be a breakout, not a rebound</td></tr>` : "";
      return divider + rowHtml(s, b, ch);
    }).join("") + "</tbody>";
  function rowHtml(s, b, ch) {
      const sp = `<td class="sp">${spark(ch?.chart?.slice(-130), s.ath)}</td>`;
      const move = targetPrice(s, state.target) / s.price - 1;
      if (!b) return `<tr><td></td><td class="l"><span class="tk">${s.ticker}</span><span class="sub">${esc(s.name)}</span></td>${sp}<td class="down">${pct(s.below_ath)}</td>
        <td>${s.beta ?? "—"}</td><td class="l muted" colspan="9">No call fits these settings (try a bigger budget, a shorter window or another ranking)</td></tr>`;
      const on = state.picks.some((p) => p.s.ticker === s.ticker);
      return `<tr class="click" data-t="${s.ticker}"><td><input type="checkbox" data-pick="${s.ticker}" ${on ? "checked" : ""} aria-label="Plan a play with ${s.ticker}"></td>
        <td class="l"><span class="tk">${s.ticker}</span>${state.own?.[s.ticker] ? `<span class="own" title="Already in your portfolio: a call adds to this exposure">own ${pctPlain(state.own[s.ticker])}</span>` : ""}<span class="sub">${esc(s.name)}</span></td>${sp}
        <td class="down">${pct(s.below_ath)}</td><td>${s.beta ?? "—"}</td>
        <td class="l">$${b.K} call<span class="sub">${b.exp} · ${Math.round(b.dte)} days</span>${optChips(s, b)}</td>
        <td>${fmt$(b.cost * 100)}</td><td>${pct(-b.beaten)}</td>
        <td><span class="pill ${cls(b.half - 1)}">${mult(b.half)}</span><span class="sub" title="Chance the stock is at least halfway there by the end of the window">${Math.round(b.pHalf * 100)}% chance</span></td><td><span class="pill ${cls(b.full - 1)}">${mult(b.full)}</span></td>
        <td class="${cls(b.flat)}">${pct(b.flat)}</td><td class="${cls(b.dip)}">${pct(b.dip)}</td>
        <td class="muted">${pct(move)}</td>${histCell(s)}</tr>`;
  }
  // keep the picks in sync with the current scenario
  state.picks = state.picks.map((p) => rows.find((r) => r.s.ticker === p.s.ticker)?.best).filter(Boolean);
  renderPicks(rows, tname);
  renderOpp(rows);
  renderPlay();
}

function renderPicks(rows, tname) {
  const top = rows.filter((r) => !r.near && r.best).slice(0, 3);
  $("#picks").innerHTML = top.map(({ s, best: b, ch }) => `
    <div class="tile pick accent" data-t="${s.ticker}" role="link" tabindex="0">
      <div class="row"><span class="tk">${s.ticker}</span><span class="pill up">${mult(b.half)} halfway</span></div>
      <div class="s">$${b.K} call · ${b.exp} · ${fmt$(b.cost * 100)}</div>
      <div class="spark">${spark(ch?.chart?.slice(-130), s.ath, 300, 40)}</div>
      <div class="mults"><span class="pill up">${mult(b.full)} if ${esc(tname)}</span><span class="pill down">${pct(b.flat)} if flat</span><span class="pill ${cls(s.below_ath)}">${pct(s.below_ath)} vs ATH</span></div>
    </div>`).join("");
}

function renderOpp(rows) {
  const c = colors();
  const pts = rows.filter((r) => !r.near && r.best).map((r) => ({ x: +(-r.s.below_ath * 100).toFixed(1), y: +r.best.half.toFixed(2), r: 5 + Math.min(12, (r.s.beta || 1) * 3.5), t: r.s.ticker }));
  const labels = {
    id: "labels",
    afterDatasetsDraw(chart) {
      const { ctx, scales: { y }, chartArea: a } = chart;
      ctx.save();
      const y1 = y.getPixelForValue(1);                    // break-even line: below it, the halfway case loses money
      if (y1 > a.top && y1 < a.bottom) {
        ctx.strokeStyle = c.ink; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(a.left, y1); ctx.lineTo(a.right, y1); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = c.ink; ctx.font = "600 11px Manrope, sans-serif"; ctx.fillText("break-even halfway", a.left + 6, y1 - 6);
      }
      ctx.fillStyle = c.text; ctx.font = "700 11px Manrope, sans-serif";
      chart.getDatasetMeta(0).data.forEach((el, i) => ctx.fillText(pts[i].t, el.x + el.options.radius + 3, el.y + 4));
      ctx.restore();
    },
  };
  makeChart("oppChart", {
    type: "bubble",
    data: { datasets: [{ data: pts, backgroundColor: alpha(c.accent, 0.35), borderColor: c.accent, borderWidth: 1.5, hoverBackgroundColor: alpha(c.accent, 0.6) }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: false }, tooltip: { ...tooltip(c), callbacks: { label: (i) => `${pts[i.dataIndex].t}: ${i.raw.x}% below ATH · ${i.raw.y}x halfway` } } },
      scales: axes(c, { yfmt: (v) => v + "x", x: { ticks: { color: c.ink, callback: (v) => v + "%" }, title: { display: true, text: "below all-time high", color: c.ink } },
        y: { title: { display: true, text: "pays if halfway", color: c.ink } } }),
      onClick: (e, els) => { if (els[0]) location.hash = `#/explore/${pts[els[0].index].t}`; } },
    plugins: [labels],
  });
}

const options = (vals, cur, f) => vals.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${f(v)}</option>`).join("");
const budgetSelect = (cur) => `<select id="planBudget" aria-label="Budget">${options([250, 500, 1000, 1500, 2500, 5000, 10000], cur, (v) => fmt$(v))}</select>`;

function renderPlay() {
  const el = $("#play");
  let picks = state.picks;
  const auto = !picks.length;
  const budget = state.planBudget ?? 1000;
  if (auto) {                                           // the best two that fit the budget together
    picks = [];
    let left = budget;
    for (const r of (state.rows || []).filter((r) => !r.near && r.best)) {
      if (r.best.cost * 100 <= left) { picks.push(r.best); left -= r.best.cost * 100; }
      if (picks.length === 2) break;
    }
  }
  if (!picks.length) {
    el.innerHTML = `<div class="card__head"><h2>Your play</h2></div><p class="muted">No call on the board fits ${fmt$(budget)}. Pick a bigger budget below or a lower "max per contract" above.</p>
      ${budgetSelect(budget)}`;
    return;
  }
  // add contracts one at a time across the picks until the budget runs out
  const legs = picks.map((b) => ({ b, n: 0 }));
  let left = budget, added = true;
  while (added) {
    added = false;
    for (const l of legs) if (l.b.cost * 100 <= left) { l.n++; left -= l.b.cost * 100; added = true; }
  }
  legs.forEach((l) => (l.spent = l.n * l.b.cost * 100));
  const spent = legs.reduce((a, l) => a + l.spent, 0);
  const scen = [["-10% dip", "dip"], ["Flat", "flat"], ["Halfway", "half"], [state.target === "ath" ? "Back to ATH" : pct(state.target), "full"]];
  const optVal = (key) => legs.reduce((a, { b, n }) => a + n * b.cost * 100 * (key === "dip" || key === "flat" ? 1 + b[key] : b[key]), 0);
  const stockMove = (b, key) => { const St = targetPrice(b.s, state.target); const m = St / b.s.price - 1;
    return key === "dip" ? -0.1 : key === "flat" ? 0 : key === "half" ? m / 2 : m; };
  const stockVal = (key) => legs.reduce((a, { b, spent }) => a + spent * (1 + stockMove(b, key)), 0);
  const rows = scen.map(([label, key]) => {
    const o = optVal(key) - spent, st = stockVal(key) - spent;
    return `<tr><td class="l">${label}</td><td class="${cls(o)}">${fmt$(o)}</td><td class="${cls(st)}">${fmt$(st)}</td></tr>`;
  }).join("");
  const fullO = optVal("full") - spent, fullS = stockVal("full") - spent, flatO = optVal("flat") - spent;
  el.innerHTML = `<div class="card__head"><h2>Your play ${auto ? '<span class="muted small">(top 2 suggested; tick rows above to choose)</span>' : ""}</h2>
      <span class="ctl" style="margin-left:auto"><label>Budget</label>${budgetSelect(budget)}</span></div>
    <div>
      ${legs.map(({ b, n }) => `<p><b>${n}×</b> ${b.s.ticker} $${b.K} call, ${b.exp} <span class="muted">(${fmt$(b.cost * 100)} each = ${fmt$(n * b.cost * 100)})</span>${n === 0 ? ' <span class="down">· doesn\'t fit what\'s left of the budget</span>' : ""}</p>`).join("")}
      <p class="muted small">Total in options: ${fmt$(spent)} of ${fmt$(budget)}${left >= 1 ? ` (${fmt$(left)} left over)` : ""}. "Same $ in stock" puts the same ${fmt$(spent)} into the shares.</p>
      <div class="verdict">If the rebound happens on time, the options make <b class="${cls(fullO)}">${fmt$(fullO)}</b> vs <b>${fmt$(fullS)}</b> from buying the same stocks.
        If nothing happens for ${state.horizon} days, the options lose <b class="down">${fmt$(Math.abs(flatO))}</b> to time decay; the stocks would be about even.</div>
    </div><table><thead><tr><th class="l">Over ${state.horizon} days</th><th>Options</th><th>Same $ in stock</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="note">Concentrated plays only make sense with money you can afford to lose entirely. Rebounds that come late or small can still take an option to $0.</p>`;
}

// option price vs history, and earnings before expiry (chips under the best call)
function optChips(s, b) {
  const out = [], p = s.iv_rank ?? s.iv_pct;
  const basis = s.iv_rank != null ? "its own logged implied volatility" : "its realized volatility over 2 years";
  if (p != null && (p < 0.3 || p > 0.7))
    out.push(`<span class="chip ${p < 0.3 ? "up" : "down"}" title="Today's option implied volatility sits at the ${Math.round(p * 100)}th percentile of ${basis}">Options ${p < 0.3 ? "cheap" : "pricey"}</span>`);
  const e = s.earn;
  if (e?.next && e.days >= 0 && (!b || e.next <= b.exp)) {
    const t = `Reports ${e.next}${e.typical ? ` · usual earnings-day move ±${(e.typical * 100).toFixed(1)}%` : ""}${e.implied != null ? ` · options price ±${(e.implied * 100).toFixed(1)}%` : ""}`;
    out.push(`<span class="chip${e.read === "rich" ? " down" : e.read === "cheap" ? " up" : ""}" title="${esc(t)}">Earnings in ${e.days} d${e.read ? " · " + e.read : ""}</span>`);
  }
  return out.length ? `<span class="chips">${out.join("")}</span>` : "";
}
function histCell(s) {
  const h = s.hist;
  if (!h) return `<td class="muted" title="Under 3 years of prices or too few similar past setups">—</td>`;
  return `<td title="${h.episodes} similar past episodes · ${h.confidence} confidence · rose ${Math.round(h.up6 * 100)}% of the time over 6 months">
    <span class="${cls(h.m6)}">${pct(h.m6, 0)}</span> / <span class="${cls(h.m12)}">${h.m12 == null ? "—" : pct(h.m12, 0)}</span>
    <span class="sub">${Math.round(h.up6 * 100)}% rose · ${h.confidence}</span></td>`;
}

// ---------------------------------------------------------------- market
function vixWord(v) { return v < 15 ? "Calm" : v < 20 ? "Normal" : v < 30 ? "Elevated fear" : "High fear"; }
function moodWord(x) { return x < 25 ? "Extreme fear" : x < 45 ? "Fear" : x < 56 ? "Neutral" : x < 76 ? "Greed" : "Extreme greed"; }
const moodCls = (x) => (x < 45 ? "down" : x >= 56 ? "up" : "");
function gauge(score) {                                 // half-dial, 0 = extreme fear (left) … 100 = extreme greed (right)
  const P = (v, R) => { const a = Math.PI * (1 - v / 100); return [(110 + R * Math.cos(a)).toFixed(1), (110 - R * Math.sin(a)).toFixed(1)]; };
  const bands = [[0, 25, "var(--bad)"], [25, 45, "color-mix(in srgb, var(--bad) 45%, var(--silver))"], [45, 56, "var(--silver)"],
    [56, 76, "color-mix(in srgb, var(--good) 45%, var(--silver))"], [76, 100, "var(--good)"]];
  const arcs = bands.map(([a, b, c]) => { const [x1, y1] = P(a + 0.6, 84), [x2, y2] = P(b - 0.6, 84);
    return `<path d="M${x1} ${y1} A84 84 0 0 1 ${x2} ${y2}" stroke="${c}" stroke-width="20" fill="none" opacity=".9"/>`; }).join("");
  const ticks = [0, 25, 50, 75, 100].map((v) => { const [x, y] = P(v, 58); return `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle">${v}</text>`; }).join("");
  const [nx, ny] = P(Math.max(0, Math.min(100, score)), 74);
  return `<svg class="gauge" viewBox="0 0 220 124" role="img" aria-label="Market mood ${score} of 100, ${moodWord(score)}">${arcs}${ticks}
    <line x1="110" y1="110" x2="${nx}" y2="${ny}" stroke="var(--ink)" stroke-width="4" stroke-linecap="round"/><circle cx="110" cy="110" r="7" fill="var(--ink)"/></svg>`;
}
function renderMood() {
  const md = state.market.mood, el = $("#moodCard");
  if (!md) { el.hidden = true; return; }
  el.hidden = false;
  const ago = [["Previous close", md.ago.prev], ["1 week ago", md.ago.week], ["1 month ago", md.ago.month], ["1 year ago", md.ago.year]]
    .filter(([, v]) => v != null)
    .map(([k, v]) => `<li><span class="muted small">${k}</span><b>${moodWord(v)}</b><span class="pill ${moodCls(v)}">${v}</span></li>`).join("");
  const parts = md.parts.map((p) => `<li><div><b>${esc(p.name)}</b> <span class="muted small">${esc(p.detail)}</span></div>
      <div class="bar"><i style="width:${p.score ?? 0}%"></i></div><span class="pill ${moodCls(p.score)}">${p.score ?? "—"}</span></li>`).join("");
  el.innerHTML = `<div class="card__head"><h2>Market mood</h2><span class="muted small">Our own fear/greed gauge from 5 signals, each ranked against its past year. Similar in spirit to CNN's Fear &amp; Greed Index, not the same numbers.</span></div>
    <div class="mood__grid">
      <div class="mood__dial">${gauge(md.score)}<div class="mood__score">${md.score}</div><div class="mood__word ${moodCls(md.score)}">${md.label}</div></div>
      <ul class="mood__ago">${ago}</ul>
      <ul class="mood__parts">${parts}</ul>
    </div>
    <div class="chart short"><canvas id="moodChart"></canvas></div>`;
  const c = colors(), lab = md.chart.map((p) => p[0]);
  lineChart("moodChart", lab, [
    { label: "Market mood", data: md.chart.map((p) => p[1]), borderColor: c.accent, backgroundColor: area(c.accent), fill: true, pointRadius: 0, borderWidth: 2, tension: 0.25 },
    { label: "25 · extreme fear", data: lab.map(() => 25), borderColor: c.bad, borderDash: [5, 4], pointRadius: 0, borderWidth: 1 },
    { label: "75 · extreme greed", data: lab.map(() => 75), borderColor: c.good, borderDash: [5, 4], pointRadius: 0, borderWidth: 1 }],
    { y: { min: 0, max: 100 } });
}
function pcWord(v) { return v == null ? "" : v > 1.0 ? "Fearful (puts > calls)" : v < 0.7 ? "Optimistic (calls dominate)" : "Neutral"; }

const tile = (k, v, s, c = "") => `<div class="tile accent"><span class="k">${k}</span><span class="v ${c}">${v}</span><span class="s">${s}</span></div>`;
function renderPulse() {
  const m = state.market;
  const md = m.mood;
  $("#pulse").className = "tiles " + (md ? "t4" : "t3");
  $("#pulse").innerHTML = (md ? tile("Market mood", `${md.score} <span class="muted" style="font-size:14px">/ 100</span>`,
      `<a href="#/market">${md.label}</a> · 1 week ago ${md.ago.week ?? "—"}`, moodCls(md.score)) : "") +
    tile("Fear index (VIX)", m.vix, vixWord(m.vix)) +
    tile("S&P 500 vs its high", pct(m.spy_below_ath, 1), `$${m.spy} · high $${m.spy_ath}`, cls(m.spy_below_ath)) +
    tile("Market put/call", ratio(m.pc_volume), pcWord(m.pc_volume) + " · SPY + QQQ");
}
let charts = {};
function colors() {
  const c = getComputedStyle(document.documentElement), g = (n) => c.getPropertyValue(n).trim();
  return { ink: g("--muted"), text: g("--ink"), grid: g("--line"), accent: g("--accent"), silver: g("--silver"), good: g("--good"), bad: g("--bad"), card: g("--card-solid") };
}
function alpha(hex, a) {                                // "#a67c1f" → rgba(…, a)
  const h = hex.replace("#", ""), n = parseInt(h.length === 3 ? h.split("").map((x) => x + x).join("") : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
function makeChart(id, config) {
  charts[id]?.destroy();
  const el = document.getElementById(id);
  if (!el) return;
  Chart.defaults.font.family = "Manrope, -apple-system, sans-serif";
  Chart.defaults.font.size = 12;
  charts[id] = new Chart(el, config);
}
function axes(c, opts = {}) {
  return {
    x: { ticks: { color: c.ink, maxTicksLimit: 8 }, grid: { display: false }, border: { color: c.grid }, ...(opts.x || {}) },
    y: { ticks: { color: c.ink, callback: opts.yfmt, maxTicksLimit: 6 }, grid: { color: c.grid }, border: { display: false }, ...(opts.y || {}) },
  };
}
function tooltip(c) { return { backgroundColor: c.card, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1, padding: 10, cornerRadius: 10, boxPadding: 4 }; }
function lineChart(id, labels, sets, opts = {}) {
  const c = colors();
  makeChart(id, { type: "line", data: { labels, datasets: sets },
    options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: sets.length > 1, labels: { color: c.ink, boxWidth: 8, boxHeight: 8, usePointStyle: true } }, tooltip: tooltip(c) },
      scales: axes(c, opts) } });
}
const area = (color) => (ctx) => {                      // soft fade under a line
  const { chart } = ctx, { ctx: g, chartArea: a } = chart;
  if (!a) return "transparent";
  const grad = g.createLinearGradient(0, a.top, 0, a.bottom);
  grad.addColorStop(0, alpha(color, 0.22)); grad.addColorStop(1, alpha(color, 0));
  return grad;
};
function spark(points, ath, w = 86, h = 26) {          // tiny 1-year price line, gold dashes = all-time high (if in range)
  if (!points || points.length < 2) return "";
  const ys = points.map((p) => p[1]), lo = Math.min(...ys), hi = Math.max(...ys);
  const top = ath && ath <= hi * 1.6 ? Math.max(hi, ath) : hi;
  const x = (i) => (i / (ys.length - 1)) * w, y = (v) => h - 2 - ((v - lo) / (top - lo || 1)) * (h - 4);
  const d = ys.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const col = ys[ys.length - 1] >= ys[0] ? "var(--good)" : "var(--bad)";
  const athLine = ath && ath <= top ? `<line x1="0" x2="${w}" y1="${y(ath).toFixed(1)}" y2="${y(ath).toFixed(1)}" stroke="var(--accent)" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke"/>` : "";
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${athLine}<path d="${d}" fill="none" stroke="${col}" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}
let vixRange = "1y";
try { vixRange = localStorage.getItem("vixRange") || "1y"; } catch (e) {}
vixRange = (location.search.match(/[?&]vix=(1m|6m|ytd|1y|2y)/) || [])[1] || vixRange;   // ?vix=2y links to a range
function drawVix() {
  const all = state.market.vix_chart, c = colors(), last = all[all.length - 1][0];
  const back = (months) => { const d = new Date(last + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() - months); return d.toISOString().slice(0, 10); };
  const from = { "1m": back(1), "6m": back(6), ytd: last.slice(0, 4) + "-01-01", "1y": back(12), "2y": back(24) }[vixRange] || back(12);
  let pts = all.filter((p) => p[0] >= from);
  if (pts.length < 2) pts = all.slice(-2);
  $$("#vixRange button").forEach((b) => b.classList.toggle("on", b.dataset.v === vixRange));
  const ys = pts.map((p) => p[1]), hi = Math.max(...ys), lo = Math.min(...ys), first = ys[0], now = ys[ys.length - 1];
  const name = { "1m": "Past month", "6m": "Past 6 months", ytd: "This year", "1y": "Past year", "2y": "Past 2 years" }[vixRange];
  $("#vixNote").innerHTML = `${name}: from ${first} to <b>${now}</b> (<span class="${cls(-(now / first - 1))}">${pct(now / first - 1)}</span>) · range ${lo}–${hi} · above 20: elevated fear · above 30: panic`;
  const lab = pts.map((p) => p[0]);
  lineChart("vixChart", lab, [
    { label: "VIX", data: ys, borderColor: c.accent, backgroundColor: area(c.accent), fill: true, pointRadius: pts.length < 40 ? 2 : 0, borderWidth: 2, tension: 0.25 },
    { label: "20 · elevated", data: lab.map(() => 20), borderColor: c.silver, borderDash: [5, 4], pointRadius: 0, borderWidth: 1 },
    { label: "30 · panic", data: lab.map(() => 30), borderColor: c.bad, borderDash: [5, 4], pointRadius: 0, borderWidth: 1 }]);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("#vixRange button");
  if (!b) return;
  vixRange = b.dataset.v;
  try { localStorage.setItem("vixRange", vixRange); } catch (err) {}
  drawVix();
});
// ---------------------------------------------------------------- history check
const pctS = (v, d = 1) => (v == null ? "—" : pct(v, d));
const share = (v) => (v == null ? "—" : Math.round(v * 100) + "%");
const CONF = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };
function trackRecord(bt) {
  if (!bt?.summary) return "";
  const S = bt.summary, name = { buy: "“Buying zone”", hold: "“Hold”", wait: "“Be patient”", all: "Every week" };
  const rows = ["buy", "hold", "wait", "all"].map((k) => { const x = S[k]; return x ? `<tr><td class="l">${name[k]}</td><td>${x.weeks}</td>
      <td class="${cls(x.m12)}">${pctS(x.m12)}</td><td>${share(x.up12)}</td></tr>` : ""; }).join("");
  const worse = S.buy?.m12 != null && S.all?.m12 != null && S.buy.m12 < S.all.m12;
  return `<details class="track"><summary>Track record of this verdict since ${bt.from?.slice(0, 4)} ${worse ? '<span class="chip down">weak</span>' : ""}</summary>
    <table class="hist__odds"><thead><tr><th class="l">When it said</th><th>Weeks</th><th>S&amp;P 12 mo later</th><th>Rose</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted small">Replayed every week using only data known at the time. ${worse
      ? "Its “buying zone” calls did <b>worse</b> than an average week: the matching describes the present well but has not timed the market. Treat the verdict as context, not a signal; staying invested has beaten it."
      : "Its calls have lined up with what followed, but past performance doesn't guarantee future results."}</p></details>`;
}
function renderLights(lights) {
  const el = $("#lights");
  if (!lights?.length) { el.hidden = true; return; }
  el.hidden = false;
  const word = { green: "Calm", amber: "Watch", red: "Warning" };
  el.innerHTML = lights.map((l) => `<div class="tile light ${esc(l.level)}"><span class="k"><i class="lamp"></i>${esc(l.name)}</span>
      <span class="v" style="font-size:20px">${word[l.level] || ""}</span><span class="s">${esc(l.value)}</span><span class="s">${esc(l.why)}</span></div>`).join("");
}
function renderScorecard(card) {
  const el = $("#scorecard");
  if (!card) { el.hidden = true; return; }
  el.hidden = false;
  const verdictWord = { buy: "Buying zone", hold: "Hold", wait: "Be patient" };
  const rows = card.results.map((r) => `<tr><td class="l">${r.date}</td><td class="l">${verdictWord[r.verdict] || "—"}</td>
      <td class="l">${r.tickers.map(esc).join(", ") || "—"}</td><td class="${cls(r.spx)}">${pctS(r.spx)}</td>
      <td class="${cls(r.top)}">${pctS(r.top)}</td><td class="${cls((r.top ?? 0) - r.spx)}">${r.top == null ? "—" : pct(r.top - r.spx, 1)}</td></tr>`).join("");
  const a = card.after_30d;
  el.innerHTML = `<div class="card__head"><h2>Live scorecard</h2><span class="muted small">Each day's verdict and top 5 are logged (since ${card.since}) and measured against what happened next</span></div>
    ${a.calls ? `<p>After 30+ days, the top 5 beat the S&amp;P 500 in <b>${share(a.beat_spx)}</b> of ${a.calls} logged days, by <b class="${cls(a.avg_edge)}">${pct(a.avg_edge, 1)}</b> on average.</p>`
      : `<p class="muted">The first results appear once logged calls are 30 days old. It builds up automatically.</p>`}
    ${rows ? `<div class="tablewrap"><table><thead><tr><th class="l">Logged</th><th class="l">Verdict</th><th class="l">Top 5</th><th>S&amp;P since</th><th>Top 5 since</th><th>Edge</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}`;
}
async function renderHistory() {
  if (!state.hist) {
    try { state.hist = await getJSON("data/history.json"); } catch (e) { return; }
  }
  const { market: m, stocks: st } = state.hist, c = colors();
  const vcls = { buy: "up", hold: "", wait: "down" }[m.verdict];
  const row = (k, label) => { const o = m.odds[k], a = o.like_today, n = o.normal;
    return `<tr><td class="l">${label}</td><td class="${cls(a?.median)}"><b>${pctS(a?.median)}</b></td><td>${share(a?.up)}</td>
      <td class="muted">${pctS(n?.median)}</td><td class="muted">${share(n?.up)}</td></tr>`; };
  const card = $("#histCard"); card.hidden = false;
  card.innerHTML = `<div class="card__head"><h2>What history says</h2><span class="pill-s">${CONF[m.confidence]}</span></div>
    <div class="hist__verdict ${vcls}">${esc(m.verdict_text)}</div>
    <p class="muted small">After the ${m.n_episodes} past moments since ${m.since} that looked most like today
      (VIX ${m.today.vix}, S&amp;P 500 ${pct(m.today.dd, 1)} from its high), here is what the S&amp;P 500 did next:</p>
    <table class="hist__odds"><thead><tr><th class="l"></th><th>Like today</th><th>Rose</th><th>Ordinary day</th><th>Rose</th></tr></thead>
      <tbody>${row("1m", "1 month later")}${row("3m", "3 months")}${row("6m", "6 months")}${row("12m", "12 months")}</tbody></table>
    <p class="muted small">Before recovering, it typically dipped another <b class="down">${pctS(m.further_drop_3m?.median)}</b>
      within 3 months (bad case ${pctS(m.further_drop_3m?.bad)}). Each past episode counts once.
      <a href="#/market" data-scroll="histDetail">See the episodes</a></p>
    ${trackRecord(state.hist.backtest)}`;
  renderLights(state.hist.lights);
  renderScorecard(state.hist.scorecard);

  const d = $("#histDetail"); d.hidden = false;
  const eps = m.episodes.map((e) => `<tr><td class="l">${e.date}</td><td class="l">${e.name ? esc(e.name) : '<span class="muted">—</span>'}</td>
      <td>${e.vix}</td><td class="down">${pct(e.dd, 1)}</td><td class="${cls(e["3m"])}">${pctS(e["3m"])}</td>
      <td class="${cls(e["6m"])}">${pctS(e["6m"])}</td><td class="${cls(e["12m"])}">${pctS(e["12m"])}</td></tr>`).join("");
  d.innerHTML = `<div class="card__head"><h2>Past moments like today</h2><span class="muted small">S&amp;P 500 since ${m.since} (log scale) · gold dots = weeks that looked like today</span></div>
    <div class="chart"><canvas id="histChart"></canvas></div>
    <div class="tablewrap"><table><thead><tr><th class="l">Closest day</th><th class="l">What was happening</th><th>VIX</th><th>Below high</th><th>3 mo later</th><th>6 mo</th><th>12 mo</th></tr></thead><tbody>${eps}</tbody></table></div>
    <p class="note">The ${m.episodes.length} closest of ${m.n_episodes} episodes, matched on VIX, VIX vs its 50-day average, distance from the high and 125-day trend.
      Historical odds, not a forecast: no two markets are the same. Not investment advice.</p>`;
  const lab = m.chart.map((p) => p[0]), marks = new Set(m.marks);
  lineChart("histChart", lab, [
    { label: "S&P 500", data: m.chart.map((p) => p[1]), borderColor: c.silver, pointRadius: 0, borderWidth: 1.5, tension: 0 },
    { label: "Like today", data: m.chart.map((p) => (marks.has(p[0]) ? p[1] : null)), borderColor: c.accent, backgroundColor: c.accent,
      showLine: false, pointRadius: 4, pointHoverRadius: 6 }],
    { y: { type: "logarithmic" } });

  const sp = $("#setups"); sp.hidden = false;
  const nameOf = (t) => state.index.stocks.find((x) => x.ticker === t)?.name || "";
  const lev = (t) => /ultra|3x|2x|leverag/i.test(nameOf(t));
  const days = (iso) => Math.round((new Date(iso + "T12:00:00") - Date.now()) / 864e5);
  const rows = st.top.map((o, i) => {
    const flags = [];
    if (o.earnings) { const n = days(o.earnings); if (n >= 0 && n <= 45) flags.push(`<span class="flag">Earnings in ${n} d</span>`); }
    if (lev(o.ticker)) flags.push(`<span class="flag">Leveraged ETF</span>`);
    o.bad_news.forEach((b) => flags.push(`<a class="flag bad" href="${safeUrl(b.url)}" target="_blank" rel="noopener noreferrer" title="${esc(b.title)}">Negative news</a>`));
    return `<tr class="click" data-t="${esc(o.ticker)}"><td class="l"><b>${i + 1}. ${esc(o.ticker)}</b></td><td class="down">${pct(o.dd, 0)}</td>
      <td class="${cls(o.m3?.median)}">${pctS(o.m3?.median)}</td><td class="${cls(o.m6.median)}"><b>${pctS(o.m6.median)}</b></td><td class="${cls(o.m12?.median)}">${pctS(o.m12?.median)}</td><td>${share(o.m6.up)}</td>
      <td class="${cls(o.m6.bad)}">${pctS(o.m6.bad)}</td><td>${o.episodes} · ${o.confidence}</td><td class="l">${flags.join(" ")}</td></tr>`; }).join("");
  sp.innerHTML = `<div class="card__head"><h2>Top 5 setups from history</h2><span class="muted small">Your stocks ranked by what they did in the 6 months after setups like today's (same distance below their high, same trend, same market fear)</span></div>
    ${st.top.length ? `<div class="tablewrap"><table><thead><tr><th class="l">Stock</th><th>Below high</th><th>3 mo later</th><th>6 mo later</th><th>12 mo later</th><th>Rose (6 mo)</th><th>Bad case (6 mo)</th><th>Episodes</th><th class="l">Watch out</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="muted">No stock has a strong enough historical pattern right now.</p>`}
    <p class="note">"Bad case" = the worst 10% of past outcomes. Ranked by typical 6-month result × how often it rose; needs at least 4 separate past episodes and 60% of them rising.
      ${st.too_young.length ? `Too new to judge (under 3 years of prices): ${st.too_young.map(esc).join(", ")}.` : ""} Click a row to see its options. Historical odds, not a forecast.</p>`;
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-scroll]");
  if (a) { e.preventDefault(); document.getElementById(a.dataset.scroll)?.scrollIntoView({ behavior: "smooth", block: "start" }); }
});
function renderMarket() {
  const m = state.market, c = colors();
  $("#marketStats").className = $("#pulse").className;
  $("#marketStats").innerHTML = $("#pulse").innerHTML;
  renderMood();
  drawVix();
  renderHistory();
  const dd = [...state.index.stocks].sort((a, b) => a.below_ath - b.below_ath);
  $("#ddChart").parentElement.style.minHeight = Math.max(260, dd.length * 18 + 50) + "px";     // room for every stock
  makeChart("ddChart", {
    type: "bar",
    data: { labels: dd.map((s) => s.ticker), datasets: [{ data: dd.map((s) => +(s.below_ath * 100).toFixed(1)),
      backgroundColor: dd.map((s) => alpha(s.below_ath < -0.5 ? c.bad : s.below_ath < -0.2 ? c.accent : c.silver, 0.75)), borderRadius: 4, barThickness: 11 }] },
    options: { indexAxis: "y", responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: false }, tooltip: { ...tooltip(c), callbacks: { label: (i) => `${i.raw}% below all-time high` } } },
      scales: { x: { ticks: { color: c.ink, callback: (v) => v + "%" }, grid: { color: c.grid }, border: { display: false }, max: 0 },
                y: { ticks: { color: c.text, autoSkip: false, font: { size: 11, weight: "700" } }, grid: { display: false } } },
      onClick: (e, els) => { if (els[0]) location.hash = `#/explore/${dd[els[0].index].ticker}`; } },
  });
  const h = (m.history || []).filter((x) => x.pc != null);
  $("#pcHistCard").hidden = h.length < 3;
  if (h.length >= 3) {
    makeChart("pcHist", { type: "line", data: { labels: h.map((x) => x.date), datasets: [
        { label: "Put/call", data: h.map((x) => x.pc), borderColor: c.accent, pointRadius: 2, borderWidth: 2, yAxisID: "y" },
        { label: "VIX", data: h.map((x) => x.vix), borderColor: c.silver, pointRadius: 2, borderWidth: 1.5, yAxisID: "y1" }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
        plugins: { legend: { labels: { color: c.ink, boxWidth: 8, boxHeight: 8, usePointStyle: true } }, tooltip: tooltip(c) },
        scales: { ...axes(c), y1: { position: "right", ticks: { color: c.ink }, grid: { display: false }, border: { display: false } } } } });
  }
  const rows = [...state.index.stocks].filter((s) => s.pc_volume != null).sort((a, b) => b.pc_volume - a.pc_volume);
  $("#pcTable").innerHTML = `<thead><tr><th class="l">Stock</th><th>Put/call (volume today)</th><th>Put/call (open interest)</th><th class="l">Read</th><th>Below ATH</th></tr></thead><tbody>` +
    rows.map((s) => `<tr class="click" data-t="${s.ticker}"><td class="l tk">${s.ticker}</td><td>${ratio(s.pc_volume)}</td><td>${ratio(s.pc_oi)}</td><td class="l muted">${pcWord(s.pc_volume)}</td><td class="down">${pct(s.below_ath)}</td></tr>`).join("") + "</tbody>";
}

// ---------------------------------------------------------------- explorer
const ex = { t: null, data: null, exp: null, type: "call", K: null, horizon: null, ivchg: 0 };

async function openTicker(t) {
  t = (t || "").trim().toUpperCase();
  if ($("#tickerSelect").querySelector(`option[value="${CSS.escape(t)}"]`)) { $("#tickerSelect").value = t; $("#tickerInput").value = ""; }
  else $("#tickerInput").value = t;
  const body = $("#exploreBody");
  if (!t) { body.innerHTML = `<div class="card empty">Type a ticker above, or open one from the board.</div>`; return; }
  const known = state.index.stocks.some((s) => s.ticker === t);
  const failed = (state.index.failed || []).find((f) => f.ticker === t);
  if (!/^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$/.test(t)) {
    body.innerHTML = `<div class="card empty"><b>${esc(t)}</b> doesn't look like a ticker symbol. Use letters only, like NVDA or BRK-B.</div>`;
    return;
  }
  if (failed) {
    body.innerHTML = `<div class="card empty"><p><b>${esc(t)}</b> ${esc(failed.error)}.</p>
      <p><a class="btn btn--ghost" target="_blank" rel="noopener" href="https://github.com/${REPO}/delete/main/watchlist/${encodeURIComponent(t)}">Remove ${esc(t)} from the watchlist</a></p></div>`;
    return;
  }
  if (!known) {
    body.innerHTML = `<div class="card empty"><p><b>${esc(t)}</b> isn't tracked yet.</p>
      <p>Add it in one click: GitHub opens with the file ready, press <b>Commit changes</b>. The scanner picks it up within a few minutes.</p>
      <p><a class="btn" target="_blank" rel="noopener" href="https://github.com/${REPO}/new/main?filename=watchlist/${encodeURIComponent(t)}&value=${encodeURIComponent(t)}">Track ${esc(t)}</a></p></div>`;
    return;
  }
  body.innerHTML = `<div class="card empty">Loading ${esc(t)}…</div>`;
  try { ex.data = await chain(t); } catch (e) {
    delete state.chains[t];
    body.innerHTML = `<div class="card empty">Couldn't load ${esc(t)} right now. Try again in a moment.</div>`; return;
  }
  ex.t = t;
  const exps = Object.keys(ex.data.chains).sort();
  ex.exp = exps.find((e) => daysTo(e) >= 60) || exps[exps.length - 1];
  ex.type = "call"; ex.K = null; ex.horizon = null; ex.ivchg = 0;
  try { renderExplorer(); } catch (e) {
    console.error(e);
    body.innerHTML = `<div class="card empty">Something in ${esc(t)}'s data couldn't be shown. Try another expiration or ticker.</div>`;
  }
}

function renderExplorer() {
  const d = ex.data, S = d.price, side = d.chains[ex.exp][ex.type === "call" ? "calls" : "puts"];
  if (!side.length) {                                   // e.g. an expiration with no puts listed
    ex.type = ex.type === "call" ? "put" : "call";
    if (!d.chains[ex.exp][ex.type === "call" ? "calls" : "puts"].length) {
      $("#exploreBody").innerHTML = `<div class="card empty">No contracts listed for ${ex.exp}. Pick another expiration.</div>`; return;
    }
    return renderExplorer();
  }
  if (ex.K == null || !side.some((c) => c[0] === ex.K)) ex.K = side.reduce((a, c) => (Math.abs(c[0] - S) < Math.abs(a[0] - S) ? c : a), side[0])[0];
  const c = side.find((x) => x[0] === ex.K), [K, bid, ask, last, iv0, oi, vol] = c, cost = pay(c), iv = iv0 > 0.05 ? iv0 : d.hv;
  const dte = daysTo(ex.exp), T = dte / 365;
  if (ex.horizon == null || ex.horizon > dte) ex.horizon = Math.min(60, Math.floor(dte));
  const g = greeks(ex.type, S, K, T, iv);
  const be = ex.type === "call" ? K + cost : K - cost;
  const atAth = bs(ex.type, d.ath, K, T, iv);
  const exps = Object.keys(d.chains).sort();
  const Th = Math.max(0, (dte - ex.horizon) / 365);
  const scen = [["-20%", S * 0.8], ["-10%", S * 0.9], ["No change", S], ["+20%", S * 1.2], ["+30%", S * 1.3], ["+50%", S * 1.5], ["Back to ATH", d.ath]];
  const valueAt = (Sx, Tx) => bs(ex.type, Sx, K, Tx, Math.max(0.01, ivAfter(iv, Sx / S - 1) * (1 + ex.ivchg)));

  $("#exploreBody").innerHTML = `
  <div class="tiles t4">
    ${tile(esc(d.name), "$" + S, `<span class="down">${pct(d.below_ath)}</span> vs high $${d.ath} (${d.ath_date})`)}
    ${tile("Beta vs S&P 500", d.beta ?? "—", "moves " + (d.beta ? d.beta.toFixed(1) + "× the market" : "—"))}
    ${tile("Volatility", d.atm_iv ? pctPlain(d.atm_iv) : "—", `option IV · actual 1-yr ${pctPlain(d.hv)}`)}
    ${tile("Put/call", ratio(d.pc_volume), `${pcWord(d.pc_volume)} · open interest ${ratio(d.pc_oi)}`)}
  </div>
  <div class="card"><div class="card__head"><h2>${d.ticker}, last 2 years</h2></div><div class="chart"><canvas id="priceChart"></canvas></div></div>
  <div class="card">
    <div class="pickers">
      <div class="ctl"><label>Type</label><div class="seg" id="exType"><button data-v="call" class="${ex.type === "call" ? "on" : ""}">Call</button><button data-v="put" class="${ex.type === "put" ? "on" : ""}">Put</button></div></div>
      <div class="ctl"><label>Expiration</label><select id="exExp">${exps.map((e) => `<option value="${e}" ${e === ex.exp ? "selected" : ""}>${e} (${Math.round(daysTo(e))} days)</option>`).join("")}</select></div>
      <div class="ctl"><label>Strike</label><select id="exK">${side.map((x) => `<option value="${x[0]}" ${x[0] === K ? "selected" : ""}>$${x[0]}${Math.abs(x[0] - S) / S < 0.02 ? " (at the money)" : ""}</option>`).join("")}</select></div>
    </div>
    <div class="greeks">
      <div><span>Cost (1 contract)</span><b>${fmt$(cost * 100)}</b><span>bid ${bid} · ask ${ask}</span></div>
      <div><span>Breakeven at expiration</span><b>$${be.toFixed(2)}</b><span>${pct(be / S - 1, 1)} from today</span></div>
      <div><span>Beaten down</span><b>${atAth > 0 ? pct(-(1 - cost / atAth)) : "—"}</b><span>vs ${fmt$(atAth * 100)} if the stock were at its ATH</span></div>
      <div><span>Chance it ends in the money</span><b>${(g.itm * 100).toFixed(0)}%</b><span>implied vol ${pctPlain(iv)}</span></div>
      <div><span>Delta</span><b>${g.delta.toFixed(2)}</b><span>${fmt$(Math.abs(g.delta) * 100)} per $1 stock move</span></div>
      <div><span>Gamma</span><b>${g.gamma.toFixed(3)}</b><span>delta change per $1</span></div>
      <div><span>Theta (time decay)</span><b class="down">${fmt$(g.theta * 100)}/day</b><span>if the stock doesn't move</span></div>
      <div><span>Vega</span><b>${fmt$(g.vega * 100)}</b><span>per 1-point IV change</span></div>
    </div>
  </div>
  <div class="card">
    <div class="card__head"><h2>What if the stock moves?</h2>
      <span class="range"><label class="muted small">after <b id="hzv">${ex.horizon}</b> days</label><input type="range" id="hz" min="0" max="${Math.floor(dte)}" value="${ex.horizon}"></span>
      <span class="range"><label class="muted small">IV <b id="ivv">${pct(ex.ivchg)}</b></label><input type="range" id="ivc" min="-50" max="50" step="5" value="${ex.ivchg * 100}"></span>
    </div>
    <div class="grid2">
      <div class="chart tall"><canvas id="payChart"></canvas></div>
      <div><table><thead><tr><th class="l">Stock</th><th>Price</th><th>Option worth</th><th>Profit/loss</th><th>Return</th></tr></thead><tbody>
        ${scen.map(([l, Sx]) => { const v = valueAt(Sx, Th) * 100, pl = v - cost * 100;
          return `<tr><td class="l">${l}</td><td>$${Sx.toFixed(2)}</td><td>${fmt$(v)}</td><td class="${cls(pl)}">${fmt$(pl)}</td><td><span class="pill ${cls(pl)}">${mult(v / (cost * 100))}</span></td></tr>`; }).join("")}
      </tbody></table>
      <p class="note">IV eases up to 10% as the stock rallies and rises up to 20% as it falls; your IV slider applies on top.</p></div>
    </div>
  </div>
  <div class="grid2">
    <div class="card"><div class="card__head"><h2>Time decay if the stock goes nowhere</h2><span class="muted small">Theta speeds up near expiration</span></div><div class="chart"><canvas id="decayChart"></canvas></div></div>
    <div class="card"><div class="card__head"><h2>Volatility smile, ${ex.exp}</h2><span class="muted small">Higher = pricier strikes</span></div><div class="chart"><canvas id="smileChart"></canvas></div></div>
  </div>
  <div class="card"><div class="card__head"><h2>Where traders are positioned, ${ex.exp}</h2><span class="muted small">Open interest by strike: calls vs puts</span></div><div class="chart short"><canvas id="oiChart"></canvas></div></div>`;

  // price chart with the all-time high line
  const C = colors(), acc = C.accent, bad = C.bad, good = C.good;
  lineChart("priceChart", d.chart.map((p) => p[0]), [{ label: d.ticker, data: d.chart.map((p) => p[1]), borderColor: acc, backgroundColor: area(acc), fill: true, pointRadius: 0, borderWidth: 2, tension: 0.2 },
    { label: `All-time high $${d.ath}`, data: d.chart.map(() => d.ath), borderColor: C.silver, borderDash: [5, 4], pointRadius: 0, borderWidth: 1 }], { yfmt: (v) => "$" + v });
  // payoff across stock prices: today, after the chosen days, at expiration
  const lo = S * 0.6, hi = Math.max(d.ath * 1.08, S * 1.6), xs = Array.from({ length: 60 }, (_, i) => lo + (hi - lo) * i / 59);
  const curve = (Tx) => xs.map((x) => +(valueAt(x, Tx) * 100 - cost * 100).toFixed(0));
  lineChart("payChart", xs.map((x) => "$" + x.toFixed(0)), [
    { label: "Today", data: curve(T), borderColor: C.silver, pointRadius: 0, borderWidth: 1.5 },
    { label: `After ${ex.horizon} days`, data: curve(Th), borderColor: acc, pointRadius: 0, borderWidth: 2.5 },
    { label: "At expiration", data: curve(0), borderColor: bad, pointRadius: 0, borderWidth: 1.5, borderDash: [4, 3] }],
    { yfmt: (v) => (v < 0 ? "-$" : "$") + Math.abs(v) });
  // time decay at today's price
  const days = Array.from({ length: Math.max(2, Math.ceil(dte) + 1) }, (_, i) => i).filter((i, _, a) => a.length < 120 || i % Math.ceil(a.length / 120) === 0 || i === Math.ceil(dte));
  lineChart("decayChart", days.map((i) => i + "d"), [{ label: "Option value", data: days.map((i) => +(bs(ex.type, S, K, Math.max(0, (dte - i) / 365), iv) * 100).toFixed(0)), borderColor: bad, backgroundColor: area(bad), fill: true, pointRadius: 0, borderWidth: 2 }],
    { yfmt: (v) => "$" + v });
  // volatility smile and open interest for this expiration (strikes within ±45% of the price)
  const near = (rowsx) => rowsx.filter((x) => x[0] >= S * 0.55 && x[0] <= S * 1.45);
  const calls = near(d.chains[ex.exp].calls), puts = near(d.chains[ex.exp].puts);
  const strikes = [...new Set([...calls, ...puts].map((x) => x[0]))].sort((a, b) => a - b);
  const byK = (rowsx, i) => { const m = new Map(rowsx.map((x) => [x[0], x[i]])); return strikes.map((k) => m.get(k) ?? null); };
  const ivs = (arr) => arr.map((v) => (v && v > 0.05 && v < 5 ? +(v * 100).toFixed(1) : null));
  lineChart("smileChart", strikes.map((k) => "$" + k), [
    { label: "Calls", data: ivs(byK(calls, 4)), borderColor: acc, pointRadius: 0, borderWidth: 2, spanGaps: true, tension: 0.3 },
    { label: "Puts", data: ivs(byK(puts, 4)), borderColor: C.silver, pointRadius: 0, borderWidth: 2, spanGaps: true, tension: 0.3 }], { yfmt: (v) => v + "%" });
  makeChart("oiChart", { type: "bar", data: { labels: strikes.map((k) => "$" + k), datasets: [
      { label: "Calls", data: byK(calls, 5), backgroundColor: alpha(acc, 0.75), borderRadius: 3 },
      { label: "Puts", data: byK(puts, 5), backgroundColor: alpha(C.silver, 0.6), borderRadius: 3 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
      plugins: { legend: { labels: { color: C.ink, boxWidth: 8, boxHeight: 8, usePointStyle: true } }, tooltip: tooltip(C) },
      scales: axes(C, { yfmt: (v) => (v >= 1000 ? v / 1000 + "k" : v) }) } });

  $("#exExp").onchange = (e) => { ex.exp = e.target.value; ex.horizon = null; renderExplorer(); };
  $("#exK").onchange = (e) => { ex.K = +e.target.value; renderExplorer(); };
  $$("#exType button").forEach((b) => (b.onclick = () => { ex.type = b.dataset.v; ex.K = null; renderExplorer(); }));
  $("#hz").oninput = (e) => { ex.horizon = +e.target.value; renderExplorer(); $("#hz").focus(); };
  $("#ivc").oninput = (e) => { ex.ivchg = +e.target.value / 100; renderExplorer(); $("#ivc").focus(); };
}

// ---------------------------------------------------------------- themes (morning silver, afternoon graphite, evening onyx)
function autoTheme() { const h = new Date().getHours(); return h >= 6 && h < 12 ? "silver" : h >= 12 && h < 18 ? "graphite" : "onyx"; }
function themeChoice() { try { return localStorage.getItem("theme") || "auto"; } catch (e) { return "auto"; } }
function applyTheme() {
  const choice = themeChoice(), t = choice === "auto" ? autoTheme() : choice;
  $$(".sw").forEach((b) => b.classList.toggle("on", b.dataset.theme === choice));
  if (document.documentElement.dataset.theme === t) return;
  document.documentElement.dataset.theme = t;
  redrawCharts();
}
function redrawCharts() {
  if (state.rows) renderOpp(state.rows);
  const tab = location.hash.split("/")[1] || "board";
  if (tab === "explore" && ex.data && $("#exK")) renderExplorer();
  if (tab === "market") renderMarket();
  if (tab === "portfolio") renderPortfolio();
}

// ---------------------------------------------------------------- portfolio: optimized core + option satellite
const pfState = { capital: 10000, sat: 0.1, core: "optimized" };

function pickForBudget(budget) {                        // the board's best calls that fit the satellite money
  if (state.picks.length) return state.picks;
  const out = []; let left = budget;
  for (const r of (state.rows || []).filter((r) => !r.near && r.best)) {
    if (r.best.cost * 100 <= left) { out.push(r.best); left -= r.best.cost * 100; }
    if (out.length === 2) break;
  }
  return out;
}

function renderPortfolio() {
  const pf = state.pf;
  if (!pf) { $("#portfolio").innerHTML = `<div class="card empty">Portfolio data isn't available yet. It appears after the next update.</div>`; return; }
  const m = pf.mixes, c = colors();
  const t = (name, x, cl = "") => tile(name, pct(x.stats.ret) + ` <span class="muted small" style="font-size:14px">a year</span>`,
    `volatility ${pctPlain(x.stats.vol)} · Sharpe ${x.stats.sharpe.toFixed(2)} · worst drop ${pct(x.max_dd)} · beta ${x.beta.toFixed(2)}`, cl);
  $("#pfTiles").innerHTML = t("Your current mix", m.current) + t("Optimized (best return per risk)", m.optimized) + t("S&P 500", m.spy);

  // ----- core + satellite planner
  const core = m[pfState.core], capital = pfState.capital, satCash = capital * pfState.sat, coreCash = capital - satCash;
  const legs = [], picks = pfState.sat > 0 ? pickForBudget(satCash) : [];
  let left = satCash, added = true;
  picks.forEach((b) => legs.push({ b, n: 0 }));
  while (added) { added = false; for (const l of legs) if (l.b.cost * 100 <= left) { l.n++; left -= l.b.cost * 100; added = true; } }
  const optCost = legs.reduce((a, l) => a + l.n * l.b.cost * 100, 0);
  const h = state.horizon;
  const satValue = (mkt) => legs.reduce((a, { b, n }) => {
    const sm = Math.max(-0.9, (b.s.beta || 1) * mkt), St = b.s.price * (1 + sm);
    return a + n * 100 * bs("call", St, b.K, Math.max(0, (b.dte - h) / 365), ivAfter(b.iv, sm));
  }, 0) + left;                                         // unspent satellite cash stays as cash
  const moves = [[-0.2, "−20%"], [-0.1, "−10%"], [0, "Flat"], [0.1, "+10%"], [0.2, "+20%"], [0.3, "+30%"]];
  const rows = moves.map(([mv, label]) => {
    const coreP = coreCash * core.beta * mv, satP = satValue(mv) - satCash, tot = coreP + satP, spyP = capital * mv;
    return `<tr><td class="l">${label}</td><td class="${cls(coreP)}">${fmt$(coreP)}</td><td class="${cls(satP)}">${fmt$(satP)}</td>
      <td class="${cls(tot)}"><b>${fmt$(tot)}</b></td><td class="${cls(tot / capital)}">${pct(tot / capital, 1)}</td><td class="muted">${fmt$(spyP)}</td></tr>`;
  }).join("");
  const segB = (id, vals, cur, f) => `<div class="seg" id="${id}">${vals.map((v) => `<button data-v="${v}" class="${v === cur ? "on" : ""}">${f(v)}</button>`).join("")}</div>`;
  $("#plan").innerHTML = `<div class="card__head"><h2>Core + satellite plan</h2><span class="muted small">A diversified core plus 1–2 rebound calls from the Board, over ${h} days (set on the Board)</span></div>
    <div class="controls" style="margin-bottom:14px">
      <div class="ctl"><label>Total capital</label><select id="pfCap">${options([1000, 2500, 5000, 10000, 25000, 50000, 100000], capital, (v) => fmt$(v))}</select></div>
      <div class="ctl"><label>In options (satellite)</label><select id="pfSat">${options([0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3], pfState.sat, (v) => pctPlain(v))}</select></div>
      <div class="ctl"><label>Core</label>${segB("pfCore", ["optimized", "current"], pfState.core, (v) => (v === "optimized" ? "Optimized" : "My current mix"))}</div>
    </div>
    <div class="grid2"><div>
      <p><b>Core:</b> ${fmt$(coreCash)} in ${pfState.core === "optimized" ? "the optimized mix" : "your current mix"} (beta ${core.beta}, so it moves about ${core.beta}× the market).</p>
      <p><b>Satellite:</b> ${legs.length ? legs.map(({ b, n }) => `${n}× ${b.s.ticker} $${b.K} call (${b.exp})`).join(", ") + ` = ${fmt$(optCost)}` : "none"}${left >= 1 && legs.length ? `, ${fmt$(left)} kept as cash` : ""}.</p>
      ${pfState.sat > 0 && !legs.length ? `<p class="down small">No board call fits ${fmt$(satCash)}; raise the capital or the satellite share.</p>` : ""}
      <p class="muted small">Stocks are assumed to move by their beta times the market; options are repriced with each one's own volatility. Tick calls on the Board to choose the satellite yourself.</p>
    </div><div class="tablewrap"><table><thead><tr><th class="l">If the market moves</th><th>Core</th><th>Satellite</th><th>Total</th><th>Return</th><th>All in S&P 500</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  $("#pfCap").onchange = (e) => { pfState.capital = +e.target.value; renderPortfolio(); };
  $("#pfSat").onchange = (e) => { pfState.sat = +e.target.value; renderPortfolio(); };
  $$("#pfCore button").forEach((b) => (b.onclick = () => { pfState.core = b.dataset.v; renderPortfolio(); }));

  // ----- efficient frontier
  const pt = (x, label, color, style = "circle", r = 7) => ({ label, data: [{ x: +(x.stats.vol * 100).toFixed(1), y: +(x.stats.ret * 100).toFixed(1) }],
    backgroundColor: color, borderColor: c.text, borderWidth: 1, pointRadius: r, pointHoverRadius: r + 2, pointStyle: style });
  makeChart("frontierChart", { type: "scatter", data: { datasets: [
      { label: "Possible mixes", data: pf.cloud.map(([v, r]) => ({ x: +(v * 100).toFixed(1), y: +(r * 100).toFixed(1) })), backgroundColor: alpha(c.silver, 0.18), pointRadius: 2, pointHoverRadius: 2 },
      { label: "Efficient frontier", type: "line", data: pf.frontier.map(([v, r]) => ({ x: +(v * 100).toFixed(1), y: +(r * 100).toFixed(1) })), borderColor: c.accent, borderWidth: 2.5, pointRadius: 0, tension: 0.3 },
      pt(m.current, "Your mix", c.silver), pt(m.optimized, "Optimized", c.accent, "star", 11), pt(m.min_vol, "Lowest risk", c.good, "rectRot"), pt(m.spy, "S&P 500", c.bad, "triangle")] },
    options: { responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { labels: { color: c.ink, boxWidth: 8, boxHeight: 8, usePointStyle: true, filter: (i) => i.text !== "Possible mixes" } },
        tooltip: { ...tooltip(c), callbacks: { label: (i) => `${i.dataset.label}: ${i.raw.y}% a year at ${i.raw.x}% volatility` } } },
      scales: axes(c, { yfmt: (v) => v + "%", x: { ticks: { color: c.ink, callback: (v) => v + "%" }, title: { display: true, text: "risk (volatility a year)", color: c.ink } },
        y: { title: { display: true, text: "expected return a year", color: c.ink } } }) } });

  // ----- growth of $10,000
  const g = pf.growth;
  lineChart("growthChart", g.dates, [
    { label: "Optimized", data: g.optimized, borderColor: c.accent, pointRadius: 0, borderWidth: 2.5 },
    { label: "Your mix", data: g.current, borderColor: c.silver, pointRadius: 0, borderWidth: 2 },
    { label: "S&P 500", data: g.spy, borderColor: c.bad, pointRadius: 0, borderWidth: 1.5, borderDash: [4, 3] }], { yfmt: (v) => "$" + (v / 1000).toFixed(0) + "k" });

  // ----- biggest weight changes
  const shifts = [...pf.assets].map((a) => ({ ...a, d: a.optimized - a.current })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 16);
  const max = Math.max(...shifts.map((a) => Math.max(a.current, a.optimized)), 0.01);
  $("#shiftTable").innerHTML = `<thead><tr><th class="l">Stock</th><th class="l">Sector</th><th>Now</th><th>Optimized</th><th class="l"></th><th>Change</th><th>Expected return</th><th>Volatility</th></tr></thead><tbody>` +
    shifts.map((a) => `<tr class="click" data-t="${a.t}"><td class="l tk">${a.t}${a.watchlist ? '<span class="sub">on the watchlist</span>' : ""}</td><td class="l muted">${esc(a.sector)}</td>
      <td>${pctPlain(a.current)}</td><td><b>${pctPlain(a.optimized)}</b></td>
      <td class="l"><span class="bar cur" style="width:${(a.current / max) * 70}px"></span><br><span class="bar" style="width:${(a.optimized / max) * 70}px"></span></td>
      <td class="${cls(a.d)}">${a.d > 0 ? "+" : ""}${(a.d * 100).toFixed(1)} pts</td><td>${pct(a.mu)}</td><td>${pctPlain(a.vol)}</td></tr>`).join("") + "</tbody>";
  $("#pfNote").textContent = `Expected returns blend each stock's last 2 years with what its beta implies (risk-free ${pctPlain(pf.rf)} + beta × 6%), so the optimizer doesn't just chase recent winners. ` +
    `${pf.assets.length} stocks considered${pf.dropped.length ? ` (${pf.dropped.join(", ")} skipped: not enough price history)` : ""}. Estimates, not investment advice.`;
}

// ---------------------------------------------------------------- backtest
const btState = { list: "holdings", size: null, hold: "max_sharpe" };
const SERIES = ["#c9a24b", "#5b8def", "#3fb68b", "#e0795b", "#9b7be0", "#d9b23f", "#4cc3d9", "#d96fa8", "#8fbf3f"];
const METRICS = [                                       // [key, label, format, better: 1 higher, -1 lower, 0 neither]
  ["ann_return", "Annual return", "pct", 1], ["volatility", "Volatility", "pct", -1], ["sharpe", "Sharpe ratio", "num", 1],
  ["sortino", "Sortino ratio", "num", 1], ["calmar", "Calmar ratio", "num", 1], ["max_drawdown", "Max drawdown", "pct", 1],
  ["var95", "VaR 95% (daily)", "pct", -1], ["cvar95", "CVaR 95% (daily)", "pct", -1], ["beta", "Beta vs S&P 500", "num", 0],
  ["alpha", "Alpha (annual)", "pct", 1], ["hhi", "HHI (concentration)", "num", 0], ["eff_n", "Effective N (1/HHI)", "num", 0],
  ["omega", "Omega ratio", "num", 1], ["pain_ratio", "Pain ratio", "num", 1], ["skew", "Skewness", "num", 1],
  ["excess_kurtosis", "Excess kurtosis", "num", -1], ["turnover", "Turnover (per year)", "pct", -1],
];
const fmtM = (v, f) => (v == null ? "—" : f === "pct" ? (v * 100).toFixed(1) + "%" : v.toFixed(2));
async function renderBacktest() {
  if (!state.bt) {
    try { state.bt = await getJSON("data/backtest.json"); }
    catch (e) { $("#btBody").innerHTML = `<div class="card empty">The backtest isn't available yet. It runs once a day; check back after the next update.</div>`; return; }
  }
  const lists = state.bt.lists.filter((l) => Object.keys(l.results).length);
  if (!lists.length) { $("#btBody").innerHTML = `<div class="card empty">No list has enough price history to test yet.</div>`; return; }
  if (!lists.some((l) => l.id === btState.list)) btState.list = lists[0].id;
  const L = lists.find((l) => l.id === btState.list);
  const sizes = Object.keys(L.results).map(Number).sort((a, b) => a - b);
  if (!sizes.includes(btState.size)) btState.size = sizes[0];
  $("#btList").innerHTML = lists.map((l) => `<option value="${esc(l.id)}" ${l.id === L.id ? "selected" : ""}>${esc(l.name)} (${l.n})</option>`).join("");
  $("#btSize").innerHTML = sizes.map((n) => `<button data-v="${n}" class="${n === btState.size ? "on" : ""}">${n}</button>`).join("");
  $("#btEdit").href = `https://github.com/${REPO}/edit/main/portfolios/my-list.json`;
  const R = L.results[String(btState.size)], c = colors();
  const keys = Object.keys(R.strategies);
  const cols = [...keys.map((k) => ({ k, ...R.strategies[k] })), { k: "spy", ...R.spy }];
  const best = {};
  for (const [m, , , dir] of METRICS) {
    if (!dir) continue;
    const vals = cols.filter((x) => x.k !== "spy").map((x) => x.metrics[m]).filter((v) => v != null);
    if (vals.length) best[m] = dir > 0 ? Math.max(...vals) : Math.min(...vals);
  }
  const table = `<table class="bt"><thead><tr><th class="l">Metric</th>${cols.map((x, i) => `<th><i class="dot-s" style="background:${x.k === "spy" ? c.silver : SERIES[i % SERIES.length]}"></i>${esc(x.label)}</th>`).join("")}</tr></thead><tbody>` +
    METRICS.map(([m, label, f]) => `<tr><td class="l">${label}</td>${cols.map((x) => { const v = x.metrics[m];
      return `<td class="${x.k !== "spy" && v != null && v === best[m] ? "best" : ""}">${fmtM(v, f)}</td>`; }).join("")}</tr>`).join("") + "</tbody></table>";
  if (!R.strategies[btState.hold]) btState.hold = keys[0];
  const H = R.strategies[btState.hold];
  const hold = (H.today || []).map(([t, w]) => `<div class="hold"><span class="tk">${esc(t)}</span><span class="bar"><i style="width:${Math.min(100, w * 400)}%"></i></span><b>${(w * 100).toFixed(1)}%</b></div>`).join("");
  $("#btBody").innerHTML = `
    <div class="card"><div class="card__head"><h2>$10,000 invested ${R.from}</h2><span class="muted small">Walk-forward: re-optimized every quarter using only the previous 2 years, trading costs included</span></div>
      <div class="chart tall"><canvas id="btGrowth"></canvas></div></div>
    <div class="grid2">
      <div class="card"><div class="card__head"><h2>Drawdowns</h2><span class="muted small">How far each strategy fell from its previous high</span></div><div class="chart"><canvas id="btDD"></canvas></div></div>
      <div class="card"><div class="card__head"><h2>What it would hold today</h2>
        <select id="btHold" aria-label="Strategy" style="margin-left:auto">${keys.map((k) => `<option value="${k}" ${k === btState.hold ? "selected" : ""}>${esc(R.strategies[k].label)}</option>`).join("")}</select></div>
        <div class="holds">${hold || '<p class="muted">—</p>'}</div>
        <p class="note">${H.names_today ?? "—"} stocks above 0.5% · from the latest 2 years of prices · caps ${Math.round(Math.min(0.25, Math.max(0.05, 3 / btState.size)) * 100)}% per stock</p></div>
    </div>
    <div class="card"><div class="card__head"><h2>Every metric, out of sample</h2><span class="muted small">${R.from} to ${R.to} · gold = best strategy on that row · risk-free ${(R.rf * 100).toFixed(1)}%</span></div>
      <div class="tablewrap">${table}</div></div>
    <p class="note">Each quarter every strategy chooses weights from the previous 2 years only, then holds them (letting them drift) until the next quarter; 0.10% of traded value is charged as cost.
      Expected returns blend each stock's history with what its beta implies, so optimizers don't just chase recent winners. Stocks join once they have a year of prices.
      <b>Hindsight warning:</b> a list chosen today is full of stocks that already did well, so every strategy on it looks better than it could have in real time; compare strategies with each other more than with the S&amp;P 500.
      "Monte Carlo (resampled)" averages the max-Sharpe weights from 20–40 randomly resampled versions of each 2-year window: steadier and more diversified, though not a way to beat the market by itself.
      ${L.missing.length ? `Not found on Yahoo: ${L.missing.map(esc).join(", ")}. ` : ""}Equal weight often wins out of sample: optimizers lean on estimates that change.
      Past results don't guarantee future ones. Not investment advice.</p>`;
  const lab = R.dates;
  lineChart("btGrowth", lab, cols.map((x, i) => ({ label: x.label, data: x.curve, borderColor: x.k === "spy" ? c.silver : SERIES[i % SERIES.length],
    borderDash: x.k === "spy" ? [5, 4] : [], pointRadius: 0, borderWidth: x.k === btState.hold ? 2.6 : 1.5, tension: 0.15 })),
    { y: { type: "logarithmic" }, yfmt: (v) => "$" + Math.round(v).toLocaleString() });
  const dd = (curve) => { let hi = -Infinity; return curve.map((v) => { hi = Math.max(hi, v); return +((v / hi - 1) * 100).toFixed(1); }); };
  lineChart("btDD", lab, cols.map((x, i) => ({ label: x.label, data: dd(x.curve), borderColor: x.k === "spy" ? c.silver : SERIES[i % SERIES.length],
    borderDash: x.k === "spy" ? [5, 4] : [], pointRadius: 0, borderWidth: 1.2, tension: 0.15 })), { yfmt: (v) => v + "%" });
}
document.addEventListener("change", (e) => {
  if (e.target.id === "btList") { btState.list = e.target.value; btState.size = null; renderBacktest(); }
  if (e.target.id === "btHold") { btState.hold = e.target.value; renderBacktest(); }
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("#btSize button");
  if (b) { btState.size = +b.dataset.v; renderBacktest(); }
});

// ---------------------------------------------------------------- news
const newsState = { t: "", level: "important", tone: "any" };
const IMPORTANT = 3, BIG = 5;
function ago(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
  return m < 60 ? `${m || 1} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
function dayLabel(iso) {
  const d = new Date(iso), t = new Date(), y = new Date(Date.now() - 864e5);
  return d.toDateString() === t.toDateString() ? "Today" : d.toDateString() === y.toDateString() ? "Yesterday"
    : d.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
}
const safeUrl = (u) => (/^https:\/\//.test(u) ? esc(u) : "#");
function newsItem(i) {
  const tone = i.sentiment > 0 ? "pos" : i.sentiment < 0 ? "neg" : "";
  const chips = i.tickers.map((t) => `<button class="ntk${i.moving.includes(t) ? " hot" : ""}" data-newst="${esc(t)}">${t === "Market" ? "Market" : esc(t)}</button>`).join("");
  const badge = i.score >= BIG ? `<span class="imp big">Big</span>` : i.score >= IMPORTANT ? `<span class="imp">Market-moving</span>` : "";
  return `<article class="news ${tone}">
    <div class="news__meta">${chips}${badge}${i.tags.map((g) => `<span class="tag">${esc(g)}</span>`).join("")}</div>
    <a class="news__title" href="${safeUrl(i.url)}" target="_blank" rel="noopener noreferrer">${esc(i.title)}</a>
    ${i.summary ? `<p class="news__sum">${esc(i.summary)}</p>` : ""}
    <div class="news__src muted small">${esc(i.publisher)} · ${ago(i.time)}${i.video ? " · video" : ""}</div></article>`;
}
async function renderNews(force) {
  if (!state.news || force) {
    try { state.news = await getJSON("data/news.json"); }
    catch (e) { $("#newsList").innerHTML = `<p class="muted">Headlines aren't available yet. They appear after the next update.</p>`; $("#moving").hidden = true; return; }
  }
  const n = state.news, items = n.items;
  const ticks = [...new Set(items.flatMap((i) => i.tickers))].sort((a, b) => (a === "Market" ? -1 : b === "Market" ? 1 : a.localeCompare(b)));
  $("#newsTicker").innerHTML = `<option value="">All stocks</option>` +
    ticks.map((t) => `<option value="${esc(t)}" ${t === newsState.t ? "selected" : ""}>${t === "Market" ? "Market-wide" : esc(t)}</option>`).join("");
  $$("#newsLevel button").forEach((b) => b.classList.toggle("on", b.dataset.v === newsState.level));
  $$("#newsTone button").forEach((b) => b.classList.toggle("on", b.dataset.v === newsState.tone));

  // stocks moving more than twice their usual daily move, each with its most important recent story
  const mv = $("#moving"); mv.hidden = false;
  const top = (t) => items.filter((i) => i.tickers.includes(t) && i.score >= IMPORTANT && Date.now() - new Date(i.time) < 864e5 * 1.5).sort((a, b) => b.score - a.score)[0];
  mv.innerHTML = `<div class="card__head"><h2>Moving unusually today</h2><span class="muted small">Stocks moving more than 2× their typical daily move (last 3 months), with their top story</span></div>` +
    (n.moving.length ? `<div class="movers">${n.moving.map((m) => { const s = top(m.ticker); return `<div class="mover">
        <div><button class="ntk hot" data-newst="${esc(m.ticker)}">${esc(m.ticker)}</button> <b class="${cls(m.chg)}">${pct(m.chg, 1)}</b>
          <span class="muted small">${Math.abs(m.z).toFixed(1)}× a usual day</span></div>
        ${s ? `<a href="${safeUrl(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a>` : `<span class="muted small">No market-moving headline yet · <a href="#/news" data-newst="${esc(m.ticker)}">all ${esc(m.ticker)} stories</a></span>`}</div>`; }).join("")}</div>`
      : `<p class="muted">None of your stocks is moving unusually right now.</p>`);

  let list = items.filter((i) => (!newsState.t || i.tickers.includes(newsState.t)) && (newsState.level === "all" || i.score >= IMPORTANT) &&
    (newsState.tone === "any" || i.sentiment === +newsState.tone));
  if (!list.length) {
    $("#newsList").innerHTML = `<p class="muted">No ${newsState.level === "important" ? "market-moving " : ""}stories${newsState.t ? " for " + esc(newsState.t) : ""} in the last 3 days${newsState.level === "important" ? `. <a href="#/news" data-newslevel="all">Show all headlines</a>` : ""}.</p>`;
    return;
  }
  let day = "", html = "";
  for (const i of list.slice(0, 150)) {
    const d = dayLabel(i.time);
    if (d !== day) { html += `<h3 class="news__day">${d}</h3>`; day = d; }
    html += newsItem(i);
  }
  $("#newsList").innerHTML = html;
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-newst]");
  if (t) { newsState.t = newsState.t === t.dataset.newst ? "" : t.dataset.newst; if (location.hash !== "#/news") location.hash = "#/news"; else renderNews(); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  const lv = e.target.closest("#newsLevel button, [data-newslevel]");
  if (lv) { e.preventDefault(); newsState.level = lv.dataset.v || lv.dataset.newslevel; renderNews(); return; }
  const tn = e.target.closest("#newsTone button");
  if (tn) { newsState.tone = tn.dataset.v; renderNews(); }
});
document.addEventListener("change", (e) => { if (e.target.id === "newsTicker") { newsState.t = e.target.value; renderNews(); } });

// ---------------------------------------------------------------- routing + wiring
function show(tab) {
  $$(".view").forEach((v) => (v.hidden = v.id !== tab));
  $$(".tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
}
function route() {
  const [, tab = "board", arg] = location.hash.split("/");
  show(["board", "explore", "portfolio", "market", "news", "backtest"].includes(tab) ? tab : "board");
  if (tab === "portfolio") renderPortfolio();
  if (tab === "explore") openTicker(arg || ex.t || "");
  if (tab === "market") renderMarket();
  if (tab === "news") renderNews();
  if (tab === "backtest") renderBacktest();
}
function seg(id, key, cb) {
  $$(`#${id} button`).forEach((b) => (b.onclick = () => {
    $$(`#${id} button`).forEach((x) => x.classList.toggle("on", x === b));
    state[key] = b.dataset.v === "ath" ? "ath" : +b.dataset.v; cb();
  }));
}

function showFreshness() {
  const mins = Math.max(0, Math.round((Date.now() - new Date(state.index.updated)) / 60000));
  $("#updated").textContent = `Prices from ${mins < 1 ? "just now" : mins < 60 ? mins + " min ago" : Math.round(mins / 60) + " h ago"}`;
  $("#dot").classList.toggle("stale", mins > 45);
}

async function checkForNewData() {
  if (document.hidden) return;                          // no work while the tab is in the background
  try {
    const idx = await getJSON("data/index.json");
    if (idx.updated === state.index.updated) return;
    const [market, pf] = await Promise.all([getJSON("data/market.json"), getJSON("data/portfolio.json").catch(() => state.pf)]);
    state.index = idx; state.market = market; state.pf = pf; state.chains = {};
    state.own = Object.fromEntries((state.pf?.assets || []).filter((a) => a.current > 0).map((a) => [a.t, a.current]));
    if (ex.t) ex.data = await chain(ex.t);              // keep the Explorer's current pick, with new prices
    renderPulse(); showFreshness();
    await renderBoard();
    const tab = location.hash.split("/")[1] || "board";
    if (tab === "explore" && ex.data && $("#exK")) renderExplorer();
    if (tab === "market") renderMarket();
    if (tab === "portfolio") renderPortfolio();
    if (tab === "news") renderNews(true); else state.news = null;
    state.hist = null; if (tab === "market") renderHistory();
    state.bt = null; if (tab === "backtest") renderBacktest();     // fresh headlines next time the tab opens
  } catch (e) { /* offline or mid-deploy: try again next time */ }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.index) { showFreshness(); checkForNewData(); } });

async function init() {
  try {
    [state.index, state.market] = await Promise.all([getJSON("data/index.json"), getJSON("data/market.json")]);
    state.pf = await getJSON("data/portfolio.json").catch(() => null);
    state.own = Object.fromEntries((state.pf?.assets || []).filter((a) => a.current > 0).map((a) => [a.t, a.current]));
  } catch (e) {
    $("#board").innerHTML = `<div class="card empty">Couldn't load market data yet. The first scan may still be running; try again in a few minutes.</div>`; return;
  }
  showFreshness();
  setInterval(showFreshness, 60 * 1000);                // keep "Prices from … ago" honest while the page stays open
  setInterval(checkForNewData, 2 * 60 * 1000);          // and pick up each new update without a reload
  applyTheme();
  setInterval(applyTheme, 5 * 60 * 1000);
  $("#tickerSelect").innerHTML = `<option value="">Choose a stock…</option>` +
    [...state.index.stocks].sort((a, b) => a.ticker.localeCompare(b.ticker)).map((s) => `<option value="${s.ticker}">${s.ticker} · ${esc(s.name)}</option>`).join("");
  renderPulse();
  seg("target", "target", renderBoard); seg("horizon", "horizon", renderBoard);
  $("#budget").onchange = (e) => { state.budget = +e.target.value; renderBoard(); };
  const qRank = new URLSearchParams(location.search).get("rank");
  if (qRank && RANKS[qRank]) { state.rank = qRank; $("#rank").value = qRank; }        // ?rank=balanced to share a ranking
  $("#rank").onchange = (e) => { state.rank = e.target.value; renderBoard(); };
  $("#paletteTab").onclick = () => $("#palette").classList.toggle("open");
  document.addEventListener("change", (e) => { if (e.target.id === "planBudget") { state.planBudget = +e.target.value; renderPlay(); } });
  $("#tickerSelect").onchange = (e) => { if (e.target.value) location.hash = `#/explore/${e.target.value}`; };
  document.addEventListener("click", (e) => {
    const pick = e.target.closest("[data-pick]");
    if (pick) {
      const t = pick.dataset.pick, row = state.rows.find((r) => r.s.ticker === t);
      if (pick.checked) { state.picks = [...state.picks.filter((p) => p.s.ticker !== t), row.best].slice(-2); }
      else state.picks = state.picks.filter((p) => p.s.ticker !== t);
      $$("[data-pick]").forEach((c) => (c.checked = state.picks.some((p) => p.s.ticker === c.dataset.pick)));
      renderPlay(); return;
    }
    const sw = e.target.closest(".sw");
    if (sw) { try { localStorage.setItem("theme", sw.dataset.theme); } catch (err) {} applyTheme(); return; }
    const row = e.target.closest("tr.click, .pick[data-t]");
    if (row && !e.target.closest("input")) location.hash = `#/explore/${row.dataset.t}`;
  });
  $("#go").onclick = () => (location.hash = `#/explore/${($("#tickerInput").value.trim() || $("#tickerSelect").value).toUpperCase()}`);
  $("#tickerInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#go").click(); });
  window.addEventListener("hashchange", route);
  await renderBoard();
  route();
}
init();
