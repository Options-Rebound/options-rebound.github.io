"""History check: what happened after past moments that looked like today.

Market: every trading day since 1990 is described by 5 numbers (VIX level, VIX vs its 50-day average, how far the
S&P 500 is below its high, the S&P 500 vs its 125-day average, and the 10-year minus 3-month Treasury yield). The
days most like today are found (nearest neighbours, each number scaled by its own spread) and grouped into separate
episodes, each counting once. The S&P 500's actual returns 1, 3, 6 and 12 months after them, compared with an
ordinary day, give a verdict: historically a buying zone, a hold, or a time to wait.

Track record: the same rule is replayed every week since 1995 using only data that was available that week, and
the S&P 500's next 6 and 12 months after each call are measured (data/history.json → backtest). A live scorecard
logs each day's verdict and top 5 so their real results can be followed as time passes.

Warning lights: credit stress (high-yield vs Treasury bonds), the yield curve, the VIX term structure and market
breadth (equal-weight vs cap-weight S&P 500). Shown next to the verdict; they don't change it.

Stocks: the same idea per tracked stock on its own history (distance below its own high, 3-month trend, market
fear), ranked by what the stock did in the 6 months after similar setups.

These are historical odds, not forecasts. Only free daily prices (Yahoo) are used.
"""
import json
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import yfinance as yf

H = {"1m": 21, "3m": 63, "6m": 126, "12m": 252}
RECENT = 63            # the last ~3 months are "today's episode", never an analogue of itself
K_MARKET = 150
WEIGHTS = {"vix": 1.0, "vix_rel": 0.6, "dd": 1.2, "mom": 0.8, "curve": 0.6}
EPISODES = [            # (start, end, name) used to label analogue periods
    ("1990-07-16", "1990-10-31", "Gulf War selloff"), ("1997-10-20", "1997-11-14", "Asian crisis"),
    ("1998-07-20", "1998-10-31", "LTCM / Russia crisis"), ("2000-03-24", "2003-03-31", "Dot-com bust"),
    ("2001-09-10", "2001-10-31", "9/11"), ("2007-10-09", "2009-06-30", "Financial crisis"),
    ("2010-04-26", "2010-07-31", "Flash crash / euro crisis"), ("2011-07-22", "2011-11-30", "US downgrade / euro crisis"),
    ("2015-08-17", "2016-02-29", "China devaluation"), ("2018-01-29", "2018-04-15", "Volmageddon"),
    ("2018-10-03", "2019-01-15", "Q4 2018 selloff"), ("2020-02-19", "2020-06-30", "COVID crash"),
    ("2022-01-03", "2022-10-31", "2022 bear market"), ("2023-03-08", "2023-03-31", "Bank failures (SVB)"),
    ("2024-07-16", "2024-08-15", "Yen carry unwind"), ("2025-02-19", "2025-05-15", "Tariff shock"),
]


# ---------------------------------------------------------------- helpers
def _days(series):
    s = series.copy()
    s.index = pd.to_datetime([d.date() for d in s.index])
    return s[~s.index.duplicated(keep="last")].astype(float)


def _fwd(px, h):
    return px.shift(-h) / px - 1


def _fwd_low(px, h):
    """Deepest further drop within the next h days (≤ 0)."""
    low = px[::-1].rolling(h, min_periods=1).min()[::-1].shift(-1)
    return (low / px - 1).clip(upper=0)


def _stats(x):
    x = pd.Series(x).dropna()
    if len(x) < 3:
        return None
    return {"median": round(float(x.median()), 4), "up": round(float((x > 0).mean()), 3),
            "bad": round(float(x.quantile(0.1)), 4), "n": int(len(x))}


def _groups(pos, gap=20):
    """Split sorted trading-day positions into separate episodes (consecutive days aren't independent evidence)."""
    pos = np.sort(np.asarray(pos))
    if not len(pos):
        return []
    cut = np.where(np.diff(pos) > gap)[0] + 1
    return np.split(pos, cut)


def _ep_values(fwd_arr, pos):
    """One value per episode: the average forward result of its days."""
    vals = []
    for g in _groups(pos):
        v = fwd_arr[g]
        v = v[~np.isnan(v)]
        if len(v):
            vals.append(float(v.mean()))
    return vals


def _nearest_pos(Z, today, upto, k):
    """Positions (< upto) of the k rows of Z nearest to `today`."""
    d = np.sqrt(((Z[:upto] - today) ** 2).sum(axis=1))
    d = np.where(np.isnan(d), np.inf, d)
    k = min(k, int(np.isfinite(d).sum()))
    idx = np.argpartition(d, k - 1)[:k] if k else np.array([], int)
    return idx, d[idx]


def _confidence(n_eps, spread):
    return "high" if n_eps >= 8 and spread < 0.6 else "medium" if n_eps >= 5 and spread < 0.9 else "low"


def _label(d):
    ds = d.strftime("%Y-%m-%d")
    return next((n for a, b, n in EPISODES if a <= ds <= b), None)


def verdict_rule(r6, n6, r12):
    """r6/r12: episode stats after moments like today; n6: an ordinary day's 6-month stats."""
    edge = (r6["median"] - n6["median"]) if r6 and n6 else 0
    if r6 and r12 and edge > 0.02 and r6["up"] >= 0.7 and r12["up"] >= 0.75:
        return "buy", "Historically a buying zone"
    if not r6 or edge < -0.02 or r6["up"] < 0.55:
        return "wait", "History says be patient"
    return "hold", "Mixed: hold, add only on plan"


# ---------------------------------------------------------------- market data
def market_frame(closes):
    with ThreadPoolExecutor(max_workers=4) as pool:      # four downloads at once: it's all waiting on Yahoo
        spx, vix, tnx, irx = (_days(x) for x in pool.map(lambda t: closes(t, "max"), ("^GSPC", "^VIX", "^TNX", "^IRX")))
    dd_full = spx / spx.cummax() - 1
    mom_full = spx / spx.rolling(125).mean() - 1
    df = pd.concat({"spx": spx, "vix": vix, "tnx": tnx, "irx": irx}, axis=1).sort_index()
    df = df[df.index >= vix.index[0]].ffill().dropna()
    df["dd"], df["mom"] = dd_full.reindex(df.index).ffill(), mom_full.reindex(df.index).ffill()
    feat = pd.DataFrame({
        "vix": np.log(df.vix), "vix_rel": df.vix / df.vix.rolling(50).mean() - 1, "dd": df.dd, "mom": df.mom,
        "curve": (df.tnx - df.irx) / 100,
    }).dropna()
    return df.loc[feat.index], feat


def market(df, feat):
    cols = list(WEIGHTS)
    w = np.array([WEIGHTS[c] for c in cols])
    X = feat[cols].values
    Z = (X - X.mean(axis=0)) / X.std(axis=0) * w
    n = len(Z)
    pos, dist = _nearest_pos(Z, Z[-1], n - RECENT, K_MARKET)
    spread = float(dist.mean())
    px = df.spx
    rows = {}
    for name, h in H.items():
        f = _fwd(px, h).values
        rows[name] = {"like_today": _stats(_ep_values(f, pos)), "normal": _stats(f[~np.isnan(f)])}
    dip = _stats(_ep_values(_fwd_low(px, 63).values, pos))
    verdict, word = verdict_rule(rows["6m"]["like_today"], rows["6m"]["normal"], rows["12m"]["like_today"])

    eps = []
    order = {p: d for p, d in zip(pos, dist)}
    groups = _groups(pos)
    for g in groups:
        best = int(min(g, key=lambda p: order[p]))
        day = feat.index[best]
        eps.append({
            "date": day.strftime("%Y-%m-%d"), "name": _label(day), "days": int(len(g)),
            "vix": round(float(df.vix.iloc[best]), 1), "dd": round(float(df.dd.iloc[best]), 4),
            **{k: (round(float(px.iloc[best + h] / px.iloc[best] - 1), 4) if best + h < n else None) for k, h in H.items() if k != "1m"},
            "dist": round(float(order[best]), 2),
        })
    eps.sort(key=lambda e: e["dist"])
    cur = df.iloc[-1]
    weekly = px.resample("W-FRI").last().dropna()
    marks = {(feat.index[p] + timedelta(days=(4 - feat.index[p].weekday()) % 7)).strftime("%Y-%m-%d") for p in pos}
    return {
        "verdict": verdict, "verdict_text": word, "confidence": _confidence(len(groups), spread),
        "today": {"vix": round(float(cur.vix), 2), "vix_rel": round(float(feat.vix_rel.iloc[-1]), 3),
                  "dd": round(float(cur.dd), 4), "mom": round(float(cur.mom), 4), "curve": round(float(feat.curve.iloc[-1]), 4),
                  "spx": round(float(cur.spx), 2)},
        "odds": rows, "further_drop_3m": dip, "similarity": round(spread, 2),
        "episodes": eps[:10], "n_episodes": len(groups), "n_days": int(len(pos)), "since": feat.index[0].strftime("%Y"),
        "chart": [[d.strftime("%Y-%m-%d"), round(float(v), 2)] for d, v in weekly.items()],
        "marks": sorted(marks),
    }


def backtest_verdicts(df, feat, start="1995-01-01", step=5):
    """Replay the verdict every `step` trading days, each time using only data known on that day:
    the scaling uses past data only, and an analogue counts only if its 12-month result was already known."""
    cols = list(WEIGHTS)
    w = np.array([WEIGHTS[c] for c in cols])
    X = feat[cols].values
    px = df.spx.values
    f6, f12 = _fwd(df.spx, 126).values, _fwd(df.spx, 252).values
    first = int(np.searchsorted(feat.index.values, np.datetime64(start)))
    calls = []
    for t in range(first, len(X), step):
        past = X[:t + 1]
        mu, sd = past.mean(axis=0), past.std(axis=0)
        Z = (past - mu) / sd * w
        upto = t - 252                                  # outcome known by day t
        if upto < 500:
            continue
        pos, _ = _nearest_pos(Z, Z[-1], upto, K_MARKET)
        norm6 = f6[:t - 126]
        r6, r12 = _stats(_ep_values(f6, pos)), _stats(_ep_values(f12, pos))
        v, _ = verdict_rule(r6, _stats(norm6[~np.isnan(norm6)]), r12)
        calls.append((feat.index[t], v, f6[t], f12[t]))
    out = {}
    for v in ("buy", "hold", "wait", "all"):
        sel = [c for c in calls if v == "all" or c[1] == v]
        a6 = np.array([c[2] for c in sel], float); a12 = np.array([c[3] for c in sel], float)
        a6, a12 = a6[~np.isnan(a6)], a12[~np.isnan(a12)]
        runs = sum(1 for i, c in enumerate(sel) if i == 0 or calls.index(c) - calls.index(sel[i - 1]) > 1) if v != "all" else 1
        out[v] = {"weeks": len(sel), "periods": runs,
                  "m6": round(float(np.median(a6)), 4) if len(a6) else None, "up6": round(float((a6 > 0).mean()), 3) if len(a6) else None,
                  "m12": round(float(np.median(a12)), 4) if len(a12) else None, "up12": round(float((a12 > 0).mean()), 3) if len(a12) else None,
                  "bad12": round(float(np.quantile(a12, 0.1)), 4) if len(a12) else None}
    return {"from": calls[0][0].strftime("%Y-%m-%d") if calls else None, "summary": out,
            "timeline": [[c[0].strftime("%Y-%m-%d"), c[1]] for c in calls]}


# ---------------------------------------------------------------- warning lights
def warning_lights(closes):
    lights = []

    def light(name, level, value, why):
        lights.append({"name": name, "level": level, "value": value, "why": why})

    def safe(fn):
        try:
            fn()
        except Exception as e:                           # one missing series never hides the rest
            print("  warning light skipped:", type(e).__name__, e)

    def credit():
        hyg, ief = _days(closes("HYG", "max")), _days(closes("IEF", "max"))
        ratio = (hyg / ief).dropna()
        stress = ratio / ratio.rolling(252, min_periods=120).max() - 1          # how far junk bonds lag their 1-year best
        now = float(stress.iloc[-1]); pctl = float((stress.dropna() < now).mean())
        lvl = "red" if pctl < 0.1 else "amber" if pctl < 0.25 else "green"
        light("Credit stress", lvl, f"junk bonds {now:+.1%} vs their 1-year best (vs Treasuries)",
              "Lenders demanding more to hold risky debt often comes before stock trouble. "
              f"Worse than {1 - pctl:.0%} of days since {ratio.index[0].year}." if lvl != "green" else
              f"Calm: better than {pctl:.0%} of days since {ratio.index[0].year}.")

    def curve():
        tnx, irx = _days(closes("^TNX", "2y")), _days(closes("^IRX", "2y"))
        c = ((tnx - irx) / 100).dropna()
        now, was_inv = float(c.iloc[-1]), bool((c.iloc[-252:] < 0).any())
        if now < 0:
            lvl, why = "amber", "Inverted (short rates above long rates): historically a recession warning, usually 6 to 18 months ahead."
        elif was_inv:
            lvl, why = "red", "Recently un-inverted: in past cycles recessions often started after the curve turned positive again."
        else:
            lvl, why = "green", "Normal upward slope."
        light("Yield curve", lvl, f"10-year minus 3-month: {now:+.2%}", why)

    def term():
        v, v3 = _days(closes("^VIX", "1mo")), _days(closes("^VIX3M", "1mo"))
        r = float((v / v3).dropna().iloc[-1])
        lvl = "red" if r > 1.05 else "amber" if r > 0.95 else "green"
        light("VIX term structure", lvl, f"1-month vs 3-month VIX: {r:.2f}",
              "Above 1: near-term panic (often near short-term lows, but moves are violent)." if lvl == "red" else
              "Near 1: stress is building." if lvl == "amber" else "Below 1: normal, calm structure.")

    def breadth():
        rsp, spy = _days(closes("RSP", "1y")), _days(closes("SPY", "1y"))
        rel = float((rsp.iloc[-1] / rsp.iloc[-64]) / (spy.iloc[-1] / spy.iloc[-64]) - 1)
        lvl = "amber" if rel < -0.05 else "green"
        light("Market breadth", lvl, f"equal-weight vs S&P 500, 3 months: {rel:+.1%}",
              "Narrow market: a few giants carry the index while the average stock lags." if lvl == "amber" else
              "Broad participation." if rel > 0 else "Roughly in line.")

    with ThreadPoolExecutor(max_workers=4) as pool:      # each light waits on its own downloads
        list(pool.map(safe, (credit, curve, term, breadth)))
    order = {"Credit stress": 0, "Yield curve": 1, "VIX term structure": 2, "Market breadth": 3}
    return sorted(lights, key=lambda l: order.get(l["name"], 9))


# ---------------------------------------------------------------- stocks
def _next_earnings(t):
    try:
        cal = yf.Ticker(t).calendar or {}
        ds = cal.get("Earnings Date") if isinstance(cal, dict) else None
        ds = [d for d in (ds or []) if isinstance(d, date) and d >= date.today()]
        return min(ds).isoformat() if ds else None
    except Exception:
        return None


def stocks(stock_closes, vix_closes, news_items, earnings=None):
    vix = _days(vix_closes)
    out = []
    for t, raw in stock_closes.items():
        s = _days(raw)
        if len(s) < 3 * 252:
            continue                                   # too young: not enough history to learn from
        df = pd.concat({"s": s, "vix": vix}, axis=1).sort_index().ffill().dropna()
        df["dd"] = df.s / s.cummax().reindex(df.index) - 1
        feat = pd.DataFrame({"dd": df.dd, "mom": df.s / df.s.rolling(63).mean() - 1, "vix": np.log(df.vix)}).dropna()
        if len(feat) < 3 * 252:
            continue
        df = df.loc[feat.index]
        X = feat.values
        Z = (X - X.mean(axis=0)) / X.std(axis=0) * np.array([1.2, 0.8, 0.8])
        pos, dist = _nearest_pos(Z, Z[-1], len(Z) - RECENT, 60)
        spread = float(dist.mean())
        f3 = _stats(_ep_values(_fwd(df.s, 63).values, pos))
        f6 = _stats(_ep_values(_fwd(df.s, 126).values, pos))
        f12 = _stats(_ep_values(_fwd(df.s, 252).values, pos))
        n_eps = len(_groups(pos))
        if not f6 or n_eps < 4:
            continue
        out.append({"ticker": t, "dd": round(float(df.dd.iloc[-1]), 4), "m3": f3, "m6": f6, "m12": f12, "episodes": n_eps,
                    "years": round(len(s) / 252, 1), "similarity": round(spread, 2),
                    "drop": _stats(_ep_values(_fwd_low(df.s, 63).values, pos)), "confidence": _confidence(n_eps, spread)})
    # rank: typical 6-month result after similar setups, weighted by how often it worked
    good = [o for o in out if o["m6"]["up"] >= 0.6 and o["m6"]["median"] > 0 and o["confidence"] != "low"]
    good.sort(key=lambda o: o["m6"]["median"] * o["m6"]["up"], reverse=True)
    top = good[:5]
    now = datetime.now(timezone.utc)
    earnings = earnings or {}
    missing = [o["ticker"] for o in top if o["ticker"] not in earnings]
    with ThreadPoolExecutor(max_workers=5) as pool:
        fetched = dict(zip(missing, pool.map(_next_earnings, missing)))
    for o in top:
        o["earnings"] = (earnings.get(o["ticker"]) or {}).get("next") if o["ticker"] in earnings else fetched.get(o["ticker"])
        bad = [i for i in news_items if o["ticker"] in i.get("tickers", []) and i.get("sentiment") == -1 and i.get("score", 0) >= 3
               and now - datetime.fromisoformat(i["time"]) < timedelta(days=3)]
        o["bad_news"] = [{"title": i["title"], "url": i["url"]} for i in bad[:2]]
    young = sorted(t for t, raw in stock_closes.items() if len(raw) < 3 * 252)
    return {"top": top, "considered": len(out), "too_young": young,
            "all": {o["ticker"]: {"m6": o["m6"]["median"], "up6": o["m6"]["up"], "m3": o["m3"]["median"] if o["m3"] else None,
                                  "m12": o["m12"]["median"] if o["m12"] else None, "up12": o["m12"]["up"] if o["m12"] else None,
                                  "confidence": o["confidence"], "episodes": o["episodes"]} for o in out}}


# ---------------------------------------------------------------- live scorecard
def scorecard(prev_log, verdict, spx, top, prices, ivs, today=None):
    """Append today's call (once per day, latest values win) and measure every earlier call against now."""
    today = today or date.today().isoformat()
    log = [e for e in prev_log if isinstance(e, dict) and e.get("date") and e["date"] != today][-750:]
    log.append({"date": today, "verdict": verdict, "spx": spx,
                "top": [[o["ticker"], prices.get(o["ticker"])] for o in top if prices.get(o["ticker"])],
                "iv": {k: v for k, v in ivs.items() if v}})
    results = []
    for e in log[:-1]:
        try:
            spx_ret = spx / e["spx"] - 1
            legs = [prices[t] / p - 1 for t, p in e.get("top", []) if prices.get(t) and p]
            top_ret = sum(legs) / len(legs) if legs else None
        except (KeyError, TypeError, ZeroDivisionError):
            continue
        age = (date.fromisoformat(today) - date.fromisoformat(e["date"])).days
        results.append({"date": e["date"], "age": age, "verdict": e.get("verdict"), "spx": round(spx_ret, 4),
                        "top": round(top_ret, 4) if top_ret is not None else None, "tickers": [t for t, _ in e.get("top", [])]})
    matured = [r for r in results if r["age"] >= 30 and r["top"] is not None]
    return log, {
        "results": results[-30:][::-1],
        "after_30d": {"calls": len(matured),
                      "beat_spx": round(sum(r["top"] > r["spx"] for r in matured) / len(matured), 3) if matured else None,
                      "avg_edge": round(float(np.mean([r["top"] - r["spx"] for r in matured])), 4) if matured else None},
        "since": log[0]["date"],
    }


def iv_rank(log, ivs):
    """True IV rank from our own daily log once it has 60+ days: where today's IV sits in its logged range."""
    out = {}
    for t, now in ivs.items():
        hist = [e["iv"][t] for e in log if isinstance(e.get("iv"), dict) and e["iv"].get(t)]
        if now and len(hist) >= 60:
            lo, hi = min(hist), max(hist)
            out[t] = round((now - lo) / (hi - lo), 3) if hi > lo else 0.5
    return out


def previous(url):
    if not url:
        return {}
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/data/history.json", timeout=20) as f:
            return json.load(f)
    except Exception:
        return {}
