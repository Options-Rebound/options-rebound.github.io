"""Earnings check per stock: how much it usually moves on earnings vs what its options price in now.

- Past moves: the last 8 reports (Yahoo earnings dates). The reaction day is the report day for reports before the
  open and the next trading day for reports after the close; the move is that day's close vs the close before it.
- Implied move: the at-the-money straddle (call + put) of the first expiration on or after the next report, as a
  share of the price. It also contains normal day-to-day risk until that expiration, so it reads a bit high.
- Report dates change rarely, so they are fetched once a day and reused (data/earnings.json carries them over).
"""
import json
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone

import numpy as np
import pandas as pd
import yfinance as yf


def _days(series):
    s = series.copy()
    s.index = pd.to_datetime([d.date() for d in s.index])
    return s[~s.index.duplicated(keep="last")].astype(float)


def _fetch(ticker, closes):
    """Next report date and the last 8 earnings-day moves for one stock (None if Yahoo has nothing)."""
    try:
        d = yf.Ticker(ticker).get_earnings_dates(limit=16)
    except Exception:
        return None
    if d is None or d.empty:
        return None
    now = datetime.now(timezone.utc)
    stamps = sorted(pd.Timestamp(x).tz_convert("UTC") if pd.Timestamp(x).tzinfo else pd.Timestamp(x).tz_localize("UTC") for x in d.index)
    past = [x for x in stamps if x < now][-8:]
    nxt = next((x for x in stamps if x >= now), None)
    s = _days(closes)
    moves = []
    for x in past:
        local = x.tz_convert("America/New_York")
        day = pd.Timestamp(local.date())
        i = int(s.index.searchsorted(day))                       # first trading day on/after the report date
        if local.hour >= 12 and i < len(s) and s.index[i] == day:
            i += 1                                               # after the close: the market reacts the next day
        if 1 <= i < len(s):
            moves.append(round(float(s.iloc[i] / s.iloc[i - 1] - 1), 4))
    return {"next": nxt.tz_convert("America/New_York").date().isoformat() if nxt is not None else None,
            "moves": moves, "fetched": date.today().isoformat()}


def implied_move(chains, price, report):
    """At-the-money straddle of the first expiration on/after the report, as a share of the price."""
    if not report or not chains or not price:
        return None, None
    exps = sorted(e for e in chains if e >= report)
    if not exps:
        return None, None
    exp = exps[0]

    def mid(row):
        bid, ask, last = row[1], row[2], row[3]
        return (bid + ask) / 2 if bid and ask else last or None
    calls = {r[0]: mid(r) for r in chains[exp]["calls"]}
    puts = {r[0]: mid(r) for r in chains[exp]["puts"]}
    both = [k for k in calls if k in puts and calls[k] and puts[k]]
    if not both:
        return None, exp
    k = min(both, key=lambda k: abs(k - price))
    return round((calls[k] + puts[k]) / price, 4), exp


def pre_report_iv(chains, price, report):
    """At-the-money implied vol of the last expiration before the report (at least 3 days out):
    the options market's own estimate of ordinary, non-earnings volatility."""
    if not chains or not price or not report:
        return None
    exps = [e for e in sorted(chains) if e < report and (date.fromisoformat(e) - date.today()).days >= 3]
    if not exps:
        return None
    ivs = [r[4] for side in ("calls", "puts") for r in chains[exps[-1]][side] if r[4] and abs(r[0] - price) <= price * 0.04]
    return sum(ivs) / len(ivs) if ivs else None


def earnings_part(straddle, normal_vol, exp, report):
    """Expected earnings-day move priced into options. A straddle is worth about 0.8 × the total move std;
    total variance = ordinary variance until expiry + the earnings jump². With only a few days left the straddle
    is almost all earnings; otherwise ordinary risk is removed using the pre-report expiration's IV."""
    if not straddle or not exp or (date.fromisoformat(exp) - date.fromisoformat(report)).days > 10:
        return None
    days = max(1, (date.fromisoformat(exp) - date.today()).days)
    if days <= 7:
        return straddle
    if not normal_vol:
        return None
    jump_var = (straddle / 0.8) ** 2 - normal_vol ** 2 * days / 365
    return round(0.8 * float(np.sqrt(jump_var)), 4) if jump_var > 0 else None


def build(tickers, stock_closes, stock_chains, prices, prev=None):
    today = date.today().isoformat()
    prev = (prev or {}).get("stocks", {})
    keep = {t: v for t, v in prev.items() if isinstance(v, dict) and v.get("fetched") == today}
    todo = [t for t in tickers if t not in keep and t in stock_closes]
    with ThreadPoolExecutor(max_workers=6) as pool:
        got = dict(zip(todo, pool.map(lambda t: _fetch(t, stock_closes[t]), todo)))
    out = {}
    for t in tickers:
        info = keep.get(t) or got.get(t)
        if not info:
            continue
        typical = float(np.median(np.abs(info["moves"]))) if info.get("moves") else None
        straddle, exp = implied_move(stock_chains.get(t), prices.get(t), info.get("next"))
        days = (date.fromisoformat(info["next"]) - date.today()).days if info.get("next") else None
        pre = pre_report_iv(stock_chains.get(t), prices.get(t), info.get("next"))
        imp = earnings_part(straddle, pre, exp, info["next"]) if info.get("next") else None
        read = None
        if imp is not None and typical:
            r = imp / typical
            read = "rich" if r > 1.3 else "cheap" if r < 0.8 else "fair"
        out[t] = {**info, "typical": round(typical, 4) if typical is not None else None, "implied": imp,
                  "straddle": straddle, "implied_exp": exp, "days": days, "read": read}
    return {"date": today, "stocks": out}


def previous(url):
    if not url:
        return {}
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/data/earnings.json", timeout=20) as f:
            return json.load(f)
    except Exception:
        return {}
