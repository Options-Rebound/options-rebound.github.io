"""History check: what happened after past moments that looked like today.

Market: every trading day since 1990 is described by 4 numbers (VIX level, VIX vs its 50-day average, how far the
S&P 500 is below its high, S&P 500 vs its 125-day average). The days most like today are found (nearest neighbours,
each number scaled by its own spread), and the S&P 500's actual returns 1, 3, 6 and 12 months after those days are
compared with an ordinary day. That gives a verdict: historically a buying zone, a hold, or a time to wait.

Stocks: the same idea per tracked stock, on its own history (distance below its own high, its 3-month trend, and
market fear), ranked by what the stock did in the 6 months after similar setups. Upcoming earnings and recent
negative headlines are attached as warnings.

These are historical odds, not forecasts. Only free daily prices (Yahoo) are used, so it reruns with every update.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import yfinance as yf

H = {"1m": 21, "3m": 63, "6m": 126, "12m": 252}
RECENT = 63            # the last ~3 months are "today's episode", never an analogue of itself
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
    x = x.dropna()
    if len(x) < 10:
        return None
    return {"median": round(float(x.median()), 4), "up": round(float((x > 0).mean()), 3),
            "bad": round(float(x.quantile(0.1)), 4), "n": int(len(x))}


def _ep_stats(f, near):
    """Odds where each past episode counts once (its days averaged), so one long crisis can't outvote the rest."""
    vals = []
    for days in _episodes(list(near.index)):
        v = f.reindex(days).dropna()
        if len(v):
            vals.append(float(v.mean()))
    if len(vals) < 3:
        return None
    x = pd.Series(vals)
    return {"median": round(float(x.median()), 4), "up": round(float((x > 0).mean()), 3),
            "bad": round(float(x.quantile(0.1)), 4), "n": int(len(x))}


def _confidence(n_eps, spread):
    return "high" if n_eps >= 8 and spread < 0.6 else "medium" if n_eps >= 5 and spread < 0.9 else "low"


def _nearest(feat, weights, k, exclude_recent=RECENT):
    """Nearest-neighbour days to the last row of feat (z-scored, weighted)."""
    z = (feat - feat.mean()) / feat.std()
    z = z * pd.Series(weights, index=feat.columns)
    today = z.iloc[-1]
    hist = z.iloc[:-exclude_recent].dropna()
    dist = np.sqrt(((hist - today) ** 2).sum(axis=1))
    near = dist.nsmallest(k)
    return near, float(near.mean())


def _episodes(days, gap=20):
    """Group neighbouring dates into separate episodes (consecutive days are not independent evidence)."""
    eps, cur, last = [], [], None
    for d in sorted(days):
        if last is not None and (d - last).days > gap * 1.45:
            eps.append(cur); cur = []
        cur.append(d); last = d
    if cur:
        eps.append(cur)
    return eps


def _label(d):
    ds = d.strftime("%Y-%m-%d")
    return next((n for a, b, n in EPISODES if a <= ds <= b), None)


def market(closes):
    spx = _days(closes("^GSPC", "max"))
    vix = _days(closes("^VIX", "max"))
    dd_full = spx / spx.cummax() - 1
    mom_full = spx / spx.rolling(125).mean() - 1
    df = pd.concat({"spx": spx, "vix": vix}, axis=1).sort_index().ffill().dropna()
    df["dd"], df["mom"] = dd_full.reindex(df.index).ffill(), mom_full.reindex(df.index).ffill()
    feat = pd.DataFrame({
        "vix": np.log(df.vix), "vix_rel": df.vix / df.vix.rolling(50).mean() - 1, "dd": df.dd, "mom": df.mom,
    }).dropna()
    near, spread = _nearest(feat, {"vix": 1.0, "vix_rel": 0.6, "dd": 1.2, "mom": 0.8}, k=150)
    px = df.spx
    rows = {}
    for name, h in H.items():
        f = _fwd(px, h)
        rows[name] = {"like_today": _ep_stats(f, near), "normal": _stats(f.loc[feat.index])}
    dip = _ep_stats(_fwd_low(px, 63), near)

    # verdict from 6- and 12-month odds compared with an ordinary day
    r6, r12 = rows["6m"]["like_today"], rows["12m"]["like_today"]
    n6, n12 = rows["6m"]["normal"], rows["12m"]["normal"]
    edge = (r6["median"] - n6["median"]) if r6 and n6 else 0
    if r6 and r12 and edge > 0.02 and r6["up"] >= 0.7 and r12["up"] >= 0.75:
        verdict, word = "buy", "Historically a buying zone"
    elif not r6 or edge < -0.02 or r6["up"] < 0.55:
        verdict, word = "wait", "History says be patient"
    else:
        verdict, word = "hold", "Mixed: hold, add only on plan"

    eps = []
    for days in _episodes(list(near.index)):
        best = min(days, key=lambda d: near[d])
        i = px.index.get_loc(best)
        eps.append({
            "date": best.strftime("%Y-%m-%d"), "name": _label(best), "days": len(days),
            "vix": round(float(df.vix.iloc[i]), 1), "dd": round(float(df.dd.iloc[i]), 4),
            **{k: (round(float(px.iloc[i + h] / px.iloc[i] - 1), 4) if i + h < len(px) else None) for k, h in H.items() if k != "1m"},
            "dist": round(float(near[best]), 2),
        })
    eps.sort(key=lambda e: e["dist"])
    cur = df.iloc[-1]
    weekly = px.resample("W-FRI").last().dropna()
    return {
        "verdict": verdict, "verdict_text": word,
        "today": {"vix": round(float(cur.vix), 2), "vix_rel": round(float(feat.vix_rel.iloc[-1]), 3),
                  "dd": round(float(cur.dd), 4), "mom": round(float(cur.mom), 4)},
        "odds": rows, "further_drop_3m": dip, "similarity": round(spread, 2),
        "episodes": eps[:10], "n_episodes": len(eps), "confidence": _confidence(len(eps), spread), "n_days": int(len(near)), "since": feat.index[0].strftime("%Y"),
        "chart": [[d.strftime("%Y-%m-%d"), round(float(v), 2)] for d, v in weekly.items()],
        "marks": sorted({(d + timedelta(days=(4 - d.weekday()) % 7)).strftime("%Y-%m-%d") for d in near.index}),  # week ending Friday
    }


def _next_earnings(t):
    try:
        cal = yf.Ticker(t).calendar or {}
        ds = cal.get("Earnings Date") if isinstance(cal, dict) else None
        ds = [d for d in (ds or []) if isinstance(d, date) and d >= date.today()]
        return min(ds).isoformat() if ds else None
    except Exception:
        return None


def stocks(stock_closes, vix_closes, news_items):
    vix = _days(vix_closes)
    out = []
    for t, raw in stock_closes.items():
        s = _days(raw)
        if len(s) < 3 * 252:
            continue                                   # too young: not enough history to learn from
        df = pd.concat({"s": s, "vix": vix}, axis=1).sort_index().ffill().dropna()
        df["dd"] = s.cummax().reindex(df.index).pipe(lambda m: df.s / m - 1)
        feat = pd.DataFrame({"dd": df.dd, "mom": df.s / df.s.rolling(63).mean() - 1, "vix": np.log(df.vix)}).dropna()
        if len(feat) < 3 * 252:
            continue
        near, spread = _nearest(feat, {"dd": 1.2, "mom": 0.8, "vix": 0.8}, k=60)
        f3, f6 = _ep_stats(_fwd(df.s, 63), near), _ep_stats(_fwd(df.s, 126), near)
        n_eps = len(_episodes(list(near.index)))
        if not f6 or n_eps < 4:
            continue
        out.append({"ticker": t, "dd": round(float(df.dd.iloc[-1]), 4), "m3": f3, "m6": f6, "episodes": n_eps,
                    "years": round(len(s) / 252, 1), "similarity": round(spread, 2),
                    "drop": _ep_stats(_fwd_low(df.s, 63), near), "confidence": _confidence(n_eps, spread)})
    # rank: typical 6-month result after similar setups, weighted by how often it worked
    good = [o for o in out if o["m6"]["up"] >= 0.6 and o["m6"]["median"] > 0 and o["confidence"] != "low"]
    good.sort(key=lambda o: o["m6"]["median"] * o["m6"]["up"], reverse=True)
    top = good[:5]
    now = datetime.now(timezone.utc)
    with ThreadPoolExecutor(max_workers=5) as pool:
        earn = dict(zip([o["ticker"] for o in top], pool.map(_next_earnings, [o["ticker"] for o in top])))
    for o in top:
        o["earnings"] = earn.get(o["ticker"])
        bad = [i for i in news_items if o["ticker"] in i.get("tickers", []) and i.get("sentiment") == -1 and i.get("score", 0) >= 3
               and now - datetime.fromisoformat(i["time"]) < timedelta(days=3)]
        o["bad_news"] = [{"title": i["title"], "url": i["url"]} for i in bad[:2]]
    young = sorted(t for t, raw in stock_closes.items() if len(raw) < 3 * 252)
    return {"top": top, "considered": len(out), "too_young": young}
