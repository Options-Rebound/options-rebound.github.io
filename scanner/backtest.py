#!/usr/bin/env python3
"""Portfolio backtester: walk-forward tests of optimized portfolios, writing data/backtest.json.

Lists: "My holdings" (portfolio/holdings.json, largest weights first), the rebound watchlist, and any file in
portfolios/*.json:  {"name": "My tech list", "tickers": ["NVDA", "AMD", ...], "weights": {"NVDA": 0.1, ...}}
(up to 100 tickers; weights optional). Each list is tested at sizes 20, 40, 60, 80, 100 (its first N tickers).

Walk-forward, so results are what each strategy could really have done:
- every quarter, each strategy picks weights using only the previous 2 years of daily returns;
- the weights then drift with prices until the next quarter; trading costs of 0.10% of turnover are charged;
- every metric is measured on those out-of-sample days only (about 8 years with 10 years of prices).
Stocks join once they have a year of history. Expected returns are half history, half what beta implies, as
in portfolio.py, so optimizers don't simply chase whatever ran hardest. Caps: no stock above max(5%, 3/N), ≤ 25%.

Strategies: your weights (if given), equal weight, inverse volatility, minimum volatility, maximum Sharpe,
maximum Sortino, minimum CVaR (exact linear program), maximum Calmar, and Monte Carlo resampled max-Sharpe
(Michaud-style: the 2-year window is resampled 40 times in 1-month blocks, each version optimized, the weights
averaged; steadier and more diversified than trusting one history). Benchmark: S&P 500 (SPY).
The heavy part runs in parallel processes (one per list size); it reruns once a day or when a list changes.
"""
import os

# one math thread per worker process: the processes already use every core, and letting each also start its own
# BLAS threads oversubscribes the CPU (measured on GitHub's 4-core runners). Must be set before numpy loads.
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_v, "1")

import hashlib  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import re
import sys
import time
import urllib.request
from concurrent.futures import ProcessPoolExecutor
from datetime import date

import numpy as np
import pandas as pd
import yfinance as yf
from scipy.optimize import linprog, minimize

VERSION = 2              # bump when the method changes, so the published result isn't reused
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VALID = re.compile(r"^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$")
MAX_TICKERS, STEP, YEARS = 100, 20, 10
LOOKBACK, MIN_OBS, COST, PREMIUM, SHRINK = 504, 252, 0.001, 0.06, 0.5
STRATS = [("yours", "Your weights"), ("equal", "Equal weight"), ("inv_vol", "Inverse volatility"),
          ("min_vol", "Min volatility"), ("max_sharpe", "Max Sharpe"), ("max_sortino", "Max Sortino"),
          ("min_cvar", "Min CVaR"), ("max_calmar", "Max Calmar"), ("resampled", "Monte Carlo (resampled)")]
RESAMPLES = 40            # Monte Carlo draws per rebalance


# ---------------------------------------------------------------- inputs
def _clean(tickers):
    out = []
    for t in tickers:
        t = str(t).strip().upper()
        if VALID.match(t) and t not in out:
            out.append(t)
    return out[:MAX_TICKERS]


def load_lists():
    lists = []
    h = json.load(open(os.path.join(ROOT, "portfolio", "holdings.json")))
    w = {k.upper(): float(v) for k, v in h["weights"].items()}
    lists.append({"id": "holdings", "name": "My holdings", "tickers": _clean(sorted(w, key=lambda t: (-w[t], t))), "weights": w})
    watch = _clean(sorted(f for f in os.listdir(os.path.join(ROOT, "watchlist")) if not f.startswith(".")))
    lists.append({"id": "watchlist", "name": "Rebound watchlist", "tickers": watch, "weights": None})
    d = os.path.join(ROOT, "portfolios")
    for f in sorted(os.listdir(d)) if os.path.isdir(d) else []:
        p = os.path.join(d, f)
        if not f.endswith(".json") or os.path.getsize(p) > 64_000:
            continue
        try:
            j = json.load(open(p))
            ticks = _clean(j.get("tickers", []))
            ws = j.get("weights") if isinstance(j.get("weights"), dict) else None
            ws = {str(k).upper(): float(v) for k, v in ws.items()
                  if isinstance(v, (int, float)) and math.isfinite(v) and 0 <= v <= 1e6} if ws else None   # no NaN/inf
        except (ValueError, TypeError, AttributeError) as e:
            print(f"  backtest: skipping {f}: {e}", file=sys.stderr)
            continue
        if len(ticks) >= 5:
            lists.append({"id": re.sub(r"[^a-z0-9-]", "-", f[:-5].lower())[:40], "name": str(j.get("name") or f[:-5])[:60],
                          "tickers": ticks, "weights": ws})
    return lists


# ---------------------------------------------------------------- strategies
def _cap_weights(w, cap):
    w = np.clip(w, 0, None)
    w = w / w.sum()
    for _ in range(50):                                  # clip at the cap, hand the excess to the rest
        over = w > cap + 1e-12
        if not over.any():
            break
        excess = (w[over] - cap).sum()
        w[over] = cap
        free = ~over & (w < cap)
        w[free] += excess * w[free] / w[free].sum() if w[free].sum() > 0 else excess / free.sum()
    return w / w.sum()


def _solve(fun, x0, cap, jac=None):
    n = len(x0)
    r = minimize(fun, x0, jac=jac, method="SLSQP", bounds=[(0, cap)] * n,
                 constraints=[{"type": "eq", "fun": lambda w: w.sum() - 1, "jac": lambda w: np.ones(n)}],
                 options={"maxiter": 300, "ftol": 1e-9})
    x = np.clip(r.x if np.isfinite(r.x).all() else x0, 0, None)
    return x / x.sum()


def _min_cvar(W, cap, alpha=0.05):
    """Rockafellar-Uryasev linear program: minimize the average of the worst 5% of days."""
    T, n = W.shape
    c = np.concatenate([np.zeros(n), [1.0], np.full(T, 1 / (alpha * T))])
    A = np.hstack([-W, -np.ones((T, 1)), -np.eye(T)])       # -W w - a - z <= 0
    res = linprog(c, A_ub=A, b_ub=np.zeros(T), A_eq=np.concatenate([np.ones(n), [0], np.zeros(T)])[None, :], b_eq=[1],
                  bounds=[(0, cap)] * n + [(None, None)] + [(0, None)] * T, method="highs")
    if not res.success:
        return None
    w = np.clip(res.x[:n], 0, None)
    return w / w.sum()


def weights_for(W, names, spy_w, rf, cap, user):
    """All strategies' weights from a lookback window of daily returns W (T × n)."""
    n = W.shape[1]
    cov = np.cov(W, rowvar=False) * 252
    cov = 0.9 * cov + 0.1 * np.diag(np.diag(cov))
    var_m = spy_w.var()
    beta = np.array([np.cov(W[:, i], spy_w)[0, 1] / var_m for i in range(n)])
    mu = SHRINK * np.clip(W.mean(axis=0) * 252, -0.8, 0.8) + (1 - SHRINK) * (rf + beta * PREMIUM)
    sd = np.sqrt(np.diag(cov))
    out = {"equal": np.full(n, 1 / n), "inv_vol": _cap_weights(1 / np.maximum(sd, 1e-4), cap)}
    if user:
        u = np.array([user.get(t, 0.0) for t in names])
        if u.sum() > 0:
            out["yours"] = u / u.sum()
    x0 = out["inv_vol"]

    out["min_vol"] = _solve(lambda w: w @ cov @ w, x0, cap, jac=lambda w: 2 * cov @ w)

    def neg_sharpe(w):
        v = np.sqrt(w @ cov @ w); ex = w @ mu - rf
        return -ex / v, -(mu * v - ex * (cov @ w) / v) / v ** 2
    out["max_sharpe"] = _solve(lambda w: neg_sharpe(w)[0], x0, cap, jac=lambda w: neg_sharpe(w)[1])

    T = len(W)

    def neg_sortino(w):
        r = W @ w; d = np.minimum(r, 0); D = np.sqrt((d ** 2).mean()) + 1e-12      # daily downside deviation
        dd = D * np.sqrt(252)
        g_dd = np.sqrt(252) * (W.T @ d) / (T * D)                                   # d(dd)/dw
        ex = w @ mu - rf
        return -ex / dd, -(mu * dd - ex * g_dd) / dd ** 2
    out["max_sortino"] = _solve(lambda w: neg_sortino(w)[0], x0, cap, jac=lambda w: neg_sortino(w)[1])

    out["min_cvar"] = _min_cvar(W, cap)
    if out["min_cvar"] is None:
        del out["min_cvar"]

    # Monte Carlo resampling: optimize max Sharpe on many block-bootstrapped versions of the window, then average
    rng = np.random.default_rng(len(W) * 1000 + n)
    T_, block = len(W), 21
    acc = np.zeros(n)
    for _ in range(RESAMPLES if n <= 40 else RESAMPLES // 2):     # fewer draws on big lists keeps runs quick
        starts = rng.integers(0, T_ - block, size=T_ // block + 1)
        Wb = np.concatenate([W[s0:s0 + block] for s0 in starts])[:T_]
        cb = np.cov(Wb, rowvar=False) * 252
        cb = 0.9 * cb + 0.1 * np.diag(np.diag(cb))
        mub = SHRINK * np.clip(Wb.mean(axis=0) * 252, -0.8, 0.8) + (1 - SHRINK) * (rf + beta * PREMIUM)

        def ns(w, cb=cb, mub=mub):
            v = np.sqrt(w @ cb @ w); ex = w @ mub - rf
            return -ex / v, -(mub * v - ex * (cb @ w) / v) / v ** 2
        acc += _solve(lambda w: ns(w)[0], x0, cap, jac=lambda w: ns(w)[1])
    out["resampled"] = acc / acc.sum()

    def neg_calmar(w):
        g = np.cumprod(1 + W @ w)
        mdd = max(0.02, float(-(g / np.maximum.accumulate(g) - 1).min()))
        return -(w @ mu) / mdd
    out["max_calmar"] = _solve(neg_calmar, out["min_vol"], cap)
    return out


# ---------------------------------------------------------------- walk-forward
def metrics(r, s, rf, hhi=None, turnover=None):
    r, s = r.align(s, join="inner")
    n = len(r)
    ann = float((1 + r).prod() ** (252 / n) - 1)
    vol = float(r.std() * np.sqrt(252))
    down = float(np.sqrt((np.minimum(r, 0) ** 2).mean()) * np.sqrt(252))
    g = (1 + r).cumprod()
    dd = g / g.cummax() - 1
    mdd = float(dd.min())
    q = float(r.quantile(0.05))
    beta = float(r.cov(s) / s.var())
    s_ann = float((1 + s).prod() ** (252 / n) - 1)
    gains, losses = float(r.clip(lower=0).sum()), float((-r).clip(lower=0).sum())
    pain = float((-dd).mean())

    def rd(x, k=4):
        return round(x, k) if x is not None and np.isfinite(x) else None
    return {
        "ann_return": rd(ann), "volatility": rd(vol), "sharpe": rd((ann - rf) / vol if vol else None, 3),
        "sortino": rd((ann - rf) / down if down else None, 3), "calmar": rd(ann / -mdd if mdd < 0 else None, 3),
        "max_drawdown": rd(mdd), "var95": rd(-q), "cvar95": rd(float(-r[r <= q].mean())),
        "beta": rd(beta, 3), "alpha": rd(ann - (rf + beta * (s_ann - rf))),
        "hhi": rd(hhi), "eff_n": rd(1 / hhi, 1) if hhi else None,
        "omega": rd(gains / losses if losses else None, 3), "pain_ratio": rd((ann - rf) / pain if pain else None, 3),
        "skew": rd(float(r.skew()), 3), "excess_kurtosis": rd(float(r.kurt()), 3),
        "turnover": rd(turnover, 3),
    }


def walk(job):
    """One list at one size: every strategy walked forward through the whole period."""
    lid, size, px, spy, rf_series, user = job
    t0 = time.time()
    rets = px.pct_change().iloc[1:]
    spy_r = spy.pct_change().reindex(rets.index)
    names_all = list(px.columns)
    dates = rets.index
    quarter = dates.to_period("Q")
    reb = [i for i in range(LOOKBACK, len(dates)) if i == LOOKBACK or quarter[i] != quarter[i - 1]]
    if not reb:
        return lid, size, None
    R = rets.fillna(0).values
    daily = {k: np.zeros(len(dates)) for k, _ in STRATS}
    held = {k: np.zeros(len(names_all)) for k, _ in STRATS}
    hhi = {k: [] for k, _ in STRATS}
    turn = {k: 0.0 for k, _ in STRATS}
    active = set()
    for j, i in enumerate(reb):
        end = reb[j + 1] if j + 1 < len(reb) else len(dates)
        win = rets.iloc[i - LOOKBACK:i]
        elig = [c for c in names_all if win[c].count() >= MIN_OBS and not np.isnan(px[c].iloc[i])]
        if len(elig) < 5:
            continue
        idx = [names_all.index(c) for c in elig]
        cap = min(0.25, max(0.05, 3 / len(elig)))
        rf = float(rf_series.iloc[:i + 1].iloc[-1]) if len(rf_series) else 0.04
        ws = weights_for(win[elig].fillna(0).values, elig, spy_r.iloc[i - LOOKBACK:i].fillna(0).values, rf, cap, user)
        for k, w in ws.items():
            new = np.zeros(len(names_all)); new[idx] = w
            cost = COST * np.abs(new - held[k]).sum() if k in active else COST * 1.0
            turn[k] += np.abs(new - held[k]).sum() if k in active else 0
            active.add(k)
            hhi[k].append(float((w ** 2).sum()))
            cur = new.copy()
            for d in range(i, end):                          # weights drift with prices until the next quarter
                pr = float(cur @ R[d])
                daily[k][d] = pr - (cost if d == i else 0)
                cur = cur * (1 + R[d]) / (1 + pr) if pr > -1 else cur
            held[k] = cur
    start = reb[0]
    span = dates[start:]
    rf_avg = float(rf_series.reindex(span, method="ffill").mean()) if len(rf_series) else 0.04
    s = spy_r.iloc[start:].fillna(0)
    years = len(span) / 252
    out = {"from": span[0].strftime("%Y-%m-%d"), "to": span[-1].strftime("%Y-%m-%d"), "rf": round(rf_avg, 4),
           "tickers": names_all, "strategies": {}}
    weekly_idx = pd.Series(1.0, index=span).resample("W-FRI").last().index
    for k, label in STRATS:
        if k not in active:
            continue
        r = pd.Series(daily[k][start:], index=span)
        g = (1 + r).cumprod().resample("W-FRI").last().reindex(weekly_idx).ffill()
        out["strategies"][k] = {"label": label, "metrics": metrics(r, s, rf_avg, float(np.mean(hhi[k])) if hhi[k] else None,
                                                                    turn[k] / years if years else None),
                                "curve": [round(float(v) * 10000) for v in g.values]}
    gs = (1 + s).cumprod().resample("W-FRI").last().reindex(weekly_idx).ffill()
    out["spy"] = {"label": "S&P 500 (SPY)", "metrics": metrics(s, s, rf_avg), "curve": [round(float(v) * 10000) for v in gs.values]}
    out["dates"] = [d.strftime("%Y-%m-%d") for d in weekly_idx]
    # what each strategy would hold today (from the latest 2 years)
    win = rets.iloc[-LOOKBACK:]
    elig = [c for c in names_all if win[c].count() >= MIN_OBS]
    if len(elig) >= 5:
        cap = min(0.25, max(0.05, 3 / len(elig)))
        rf_now = float(rf_series.iloc[-1]) if len(rf_series) else 0.04
        now = weights_for(win[elig].fillna(0).values, elig, spy_r.iloc[-LOOKBACK:].fillna(0).values, rf_now, cap, user)
        for k, w in now.items():
            if k in out["strategies"]:
                order = np.argsort(-w)
                out["strategies"][k]["today"] = [[elig[i], round(float(w[i]), 4)] for i in order if w[i] >= 0.005][:25]
                out["strategies"][k]["names_today"] = int((w >= 0.005).sum())
    out["seconds"] = round(time.time() - t0, 1)
    return lid, size, out


def main(out_dir):
    t0 = time.time()
    lists = load_lists()
    today = date.today().isoformat()
    key = hashlib.sha256(json.dumps([VERSION, today, lists], sort_keys=True).encode()).hexdigest()[:16]
    site = os.environ.get("SITE_URL", "")
    if site:                                               # same day, same lists: reuse the published result
        try:
            with urllib.request.urlopen(site.rstrip("/") + "/data/backtest.json", timeout=20) as f:
                prev = json.load(f)
            if prev.get("key") == key:
                json.dump(prev, open(os.path.join(out_dir, "backtest.json"), "w"), separators=(",", ":"))
                print("backtest: unchanged today, reused")
                return
        except Exception:
            pass
    universe = sorted({t for l in lists for t in l["tickers"]} | {"SPY"})
    px = yf.download(universe, period=f"{YEARS}y", auto_adjust=True, progress=False, threads=True)["Close"]
    px = px.dropna(axis=1, how="all")
    px.index = pd.to_datetime([d.date() for d in px.index])
    try:
        irx = yf.Ticker("^IRX").history(period=f"{YEARS}y")["Close"].dropna() / 100
        irx.index = pd.to_datetime([d.date() for d in irx.index])
    except Exception:
        irx = pd.Series(dtype=float)
    spy = px["SPY"]
    jobs, meta = [], []
    for l in lists:
        have = [t for t in l["tickers"] if t in px.columns and t != "SPY"]
        missing = [t for t in l["tickers"] if t not in px.columns]
        sizes = sorted({min(n, len(have)) for n in range(STEP, MAX_TICKERS + 1, STEP) if n - STEP < len(have)})
        meta.append({"id": l["id"], "name": l["name"], "n": len(have), "missing": missing, "sizes": sizes,
                     "has_weights": bool(l.get("weights"))})
        for n in sizes:
            jobs.append((l["id"], n, px[have[:n]], spy, irx, l.get("weights")))
    jobs.sort(key=lambda j: -j[2].shape[1])                    # biggest first, so no straggler finishes last alone
    results = {}
    workers = max(1, min(len(jobs), os.cpu_count() or 2))
    with ProcessPoolExecutor(max_workers=workers) as pool:      # CPU-heavy: real parallel processes pay off here
        for lid, size, res in pool.map(walk, jobs):
            if res:
                results.setdefault(lid, {})[str(size)] = res
    out = {"date": today, "key": key, "lists": [{**m, "results": results.get(m["id"], {})} for m in meta],
           "seconds": round(time.time() - t0)}
    json.dump(out, open(os.path.join(out_dir, "backtest.json"), "w"), separators=(",", ":"))
    for m in out["lists"]:
        for n, r in m["results"].items():
            best = max(r["strategies"].items(), key=lambda kv: kv[1]["metrics"]["sharpe"] or -9)
            print(f"backtest {m['name']} ({n}): {r['from']}..{r['to']}, best Sharpe {best[1]['label']} "
                  f"{best[1]['metrics']['sharpe']} vs SPY {r['spy']['metrics']['sharpe']} ({r['seconds']}s)")
    print(f"backtest: {len(jobs)} runs in {out['seconds']}s on {workers} processes")


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "site", "data")
    os.makedirs(out, exist_ok=True)
    main(out)
