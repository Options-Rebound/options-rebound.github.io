#!/usr/bin/env python3
"""Options Rebound scanner: writes the JSON the website reads.

    python scanner/scan.py [--out site/data] [TICKER ...]

For every ticker in watchlist/ (one file per ticker), it saves:
  data/chains/<T>.json   every expiration's calls and puts (strike, bid, ask, last, IV, open interest, volume)
  data/index.json        one summary line per stock (price, all-time high, beta, volatility, put/call ratios)
  data/earnings.json     next report, usual earnings-day move vs the move options price in (see earnings.py)
  data/log.json          daily log of verdicts, top 5 and option IVs (feeds the live scorecard and true IV rank)
  data/history.json      what happened after past moments like today (market verdict + top 5 setups, see history.py)
  data/news.json         recent headlines for the watchlist, scored for impact (see news.py)
  data/market.json       VIX, S&P 500 distance from its high, market put/call ratio (+ a short history),
                         and the 0-100 "market mood" gauge (see mood())

Greeks and scenarios are computed in the browser from this data.
Network work is done in parallel threads (it is all waiting on Yahoo, not CPU).
"""
import argparse
import json
import math
import re
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone

import numpy as np
import yfinance as yf

import earnings
import history
import news

STOCK_CLOSES = {}                                            # full price history per stock, reused by history.py
STOCK_CHAINS = {}                                            # option chains per stock, reused by earnings.py
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TICKER_WORKERS = int(os.environ.get("TICKER_WORKERS", 6))   # stocks fetched at once
CHAIN_WORKERS = int(os.environ.get("CHAIN_WORKERS", 4))     # expirations fetched at once per stock
RETRIES = 3


def retry(fn, *a, **k):
    for i in range(RETRIES):
        try:
            return fn(*a, **k)
        except Exception as e:                      # Yahoo throttles bursts; back off and try again
            if i == RETRIES - 1:
                raise
            time.sleep(2 * (i + 1))


def r(x, n=2):
    return None if x is None or (isinstance(x, float) and (math.isnan(x) or math.isinf(x))) else round(float(x), n)


VALID = re.compile(r"^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$")      # NVDA, BRK-B, BF.B


def watchlist():
    """Ticker files in watchlist/; names that can't be a ticker are ignored (reported, never fatal)."""
    d = os.path.join(ROOT, "watchlist")
    names = {f.strip().upper() for f in os.listdir(d) if not f.startswith(".") and f.strip()}
    bad = sorted(n for n in names if not VALID.match(n))
    if bad:
        print("  ignoring names that aren't tickers:", ", ".join(bad), file=sys.stderr)
    return sorted(n for n in names if VALID.match(n)), bad


def closes(ticker, period):
    h = retry(yf.Ticker(ticker).history, period=period, auto_adjust=True)
    return h["Close"].dropna()


def beta_vs(stock, market):
    s, m = stock.pct_change().dropna(), market.pct_change().dropna()
    j = s.to_frame("s").join(m.to_frame("m"), how="inner").dropna().iloc[-504:]   # about 2 years
    if len(j) < 60:
        return None, None
    raw = float(np.cov(j["s"], j["m"])[0, 1] / j["m"].var())
    return raw, 0.67 * raw + 0.33                                                   # Blume-adjusted: drifts toward 1


def chain_rows(df, lo, hi):
    out = []
    for row in df.itertuples(index=False):
        k = float(row.strike)
        if not lo <= k <= hi:
            continue
        bid, ask, last = (float(x) if x == x else 0.0 for x in (row.bid, row.ask, row.lastPrice))
        if not (bid or ask or last):
            continue
        iv = float(row.impliedVolatility) if row.impliedVolatility == row.impliedVolatility else 0.0
        oi = int(row.openInterest) if row.openInterest == row.openInterest else 0
        vol = int(row.volume) if row.volume == row.volume else 0
        out.append([r(k, 3), r(bid), r(ask), r(last), r(iv, 4), oi, vol])
    return out


def scan_ticker(ticker, spy_closes):
    t = yf.Ticker(ticker)
    hist = retry(t.history, period="max", auto_adjust=True)["Close"].dropna()
    if hist.empty:
        raise LookupError("wasn't found on the market (no price history)")
    STOCK_CLOSES[ticker] = hist
    price = float(hist.iloc[-1])
    ath_i = hist.idxmax()
    ath = float(hist.max())
    one_year = hist.iloc[-252:]
    raw_beta, adj_beta = beta_vs(hist, spy_closes)
    rets = hist.pct_change().dropna()
    hv = float(rets.iloc[-252:].std() * math.sqrt(252))
    hv30 = float(rets.iloc[-21:].std() * math.sqrt(252))
    chg_1d = float(rets.iloc[-1]) if len(rets) else None
    usual = float(rets.iloc[-61:-1].std()) if len(rets) > 30 else None          # a typical day over the last 3 months
    move_z = chg_1d / usual if chg_1d is not None and usual else None
    # chart: the last 2 years, about 260 points
    two = hist.iloc[-504:]
    step = max(1, len(two) // 260)
    chart = [[d.strftime("%Y-%m-%d"), r(v)] for d, v in list(two.items())[::step]]

    exps = [e for e in retry(lambda: t.options) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(e))]   # only real dates reach the site
    if not exps:
        raise LookupError("has no listed options")
    lo, hi = price * 0.3, max(price * 2.2, ath * 1.25)

    def one(exp):
        ch = retry(t.option_chain, exp)
        return exp, chain_rows(ch.calls, lo, hi), chain_rows(ch.puts, lo, hi)

    chains = {}
    with ThreadPoolExecutor(max_workers=CHAIN_WORKERS) as pool:
        for exp, calls, puts in pool.map(one, exps):
            if calls or puts:
                chains[exp] = {"calls": calls, "puts": puts}

    pv = sum(p[6] for c in chains.values() for p in c["puts"])
    cv = sum(p[6] for c in chains.values() for p in c["calls"])
    po = sum(p[5] for c in chains.values() for p in c["puts"])
    co = sum(p[5] for c in chains.values() for p in c["calls"])
    # at-the-money implied volatility, about a month out
    atm_iv = None
    for exp in sorted(chains):
        if (date.fromisoformat(exp) - date.today()).days >= 20:
            ivs = [row[4] for side in ("calls", "puts") for row in chains[exp][side]
                   if row[4] and abs(row[0] - price) <= price * 0.03]
            if ivs:
                atm_iv = sum(ivs) / len(ivs)
                break
    STOCK_CHAINS[ticker] = chains
    # option prices vs history: where today's implied vol sits among the stock's 30-day realized vol over 2 years
    rv = (rets.rolling(21).std() * math.sqrt(252)).iloc[-504:].dropna()
    iv_pct = float((rv < atm_iv).mean()) if atm_iv and len(rv) > 100 else None
    try:
        name = str(t.info.get("shortName") or ticker)[:80]
    except Exception:
        name = ticker
    summary = {
        "ticker": ticker, "name": name, "price": r(price), "ath": r(ath), "ath_date": ath_i.strftime("%Y-%m-%d"),
        "below_ath": r(price / ath - 1, 4), "high_1y": r(float(one_year.max())), "low_1y": r(float(one_year.min())),
        "beta": r(adj_beta, 2), "beta_raw": r(raw_beta, 2), "hv": r(hv, 4), "hv30": r(hv30, 4), "atm_iv": r(atm_iv, 4),
        "pc_volume": r(pv / cv, 2) if cv else None, "pc_oi": r(po / co, 2) if co else None,
        "chg_1d": r(chg_1d, 4), "move_z": r(move_z, 1),
        "iv_pct": r(iv_pct, 3), "iv_vs_hv": r(atm_iv / hv30, 2) if atm_iv and hv30 else None,
        "expirations": len(chains), "contracts": sum(len(c["calls"]) + len(c["puts"]) for c in chains.values()),
    }
    detail = {**summary, "chart": chart, "chains": chains}
    return summary, detail


def market(prev_history, spy_max):
    vix2 = closes("^VIX", "3y")          # 3 years: a full year of gauge readings, each ranked against the year before it
    vix = vix2.iloc[-252:]
    spy = float(spy_max.iloc[-1])
    # market put/call proxy: SPY + QQQ option volume and open interest, expirations within 60 days (fetched in parallel)
    jobs = []
    for sym in ("SPY", "QQQ"):
        t = yf.Ticker(sym)
        jobs += [(t, e) for e in retry(lambda: t.options) if (date.fromisoformat(e) - date.today()).days <= 60]

    def sums(job):
        ch = retry(job[0].option_chain, job[1])
        return (int(ch.puts["volume"].fillna(0).sum()), int(ch.calls["volume"].fillna(0).sum()),
                int(ch.puts["openInterest"].fillna(0).sum()), int(ch.calls["openInterest"].fillna(0).sum()))
    with ThreadPoolExecutor(max_workers=8) as pool:
        totals = list(pool.map(sums, jobs))
    pv, cv, po, co = (sum(x[i] for x in totals) for i in range(4))
    today = date.today().isoformat()
    pc = r(pv / cv, 2) if cv else None
    hist = [h for h in prev_history if h.get("date") != today][-400:]
    hist.append({"date": today, "vix": r(float(vix.iloc[-1])), "pc": pc, "spy_below_ath": r(spy / float(spy_max.max()) - 1, 4)})
    try:
        md = mood(spy_max, vix2, pc, {h["date"]: h.get("pc") for h in hist})
    except Exception as e:                                   # the gauge is a bonus: never let it take the site down
        print("  mood gauge skipped:", type(e).__name__, e, file=sys.stderr)
        md = None
    if md:
        hist[-1]["mood"] = md["score"]
    return {
        "mood": md,
        "vix": r(float(vix.iloc[-1])), "vix_chart": [[d.strftime("%Y-%m-%d"), r(v)] for d, v in vix2.iloc[-505:].items()],   # 2 years
        "spy": r(spy), "spy_ath": r(float(spy_max.max())), "spy_below_ath": r(spy / float(spy_max.max()) - 1, 4),
        "pc_volume": pc, "pc_oi": r(po / co, 2) if co else None, "history": hist,
    }


MOOD_BANDS = ((25, "Extreme fear"), (45, "Fear"), (56, "Neutral"), (76, "Greed"), (101, "Extreme greed"))


def mood_word(x):
    return next(w for lim, w in MOOD_BANDS if x < lim)


def by_day(series):
    """Daily closes keyed by calendar date (Yahoo stamps indexes and ETFs in different time zones)."""
    s = series.copy()
    s.index = [d.strftime("%Y-%m-%d") for d in s.index]
    return s[~s.index.duplicated(keep="last")]


def pc_score(pc):
    """SPY+QQQ put/call → 0-100: 1.0 is neutral (index options carry many hedging puts), each 0.1 above is 10 points of fear."""
    return None if pc is None else max(0.0, min(100.0, 50 - (pc - 1.0) * 100))


def mood(spy_max, vix, pc_today, pc_by_day):
    """Our own fear/greed gauge in the spirit of CNN's (not CNN's numbers). Each signal is ranked against its own
    past year (0 = most fearful reading of the year, 100 = most greedy), and the gauge is their average:
      momentum     SPY vs its 125-day average
      volatility   VIX vs its 50-day average (higher = fear)
      safe haven   20-day return of stocks (SPY) minus long Treasuries (TLT)
      junk bonds   20-day return of high-yield bonds (HYG) minus Treasuries (IEF)
      put/call     today's SPY+QQQ put/call ratio (fixed scale; we only have a short history of it)"""
    import pandas as pd
    with ThreadPoolExecutor(max_workers=3) as pool:
        tlt, hyg, ief = pool.map(lambda t: by_day(closes(t, "3y")), ("TLT", "HYG", "IEF"))
    spy, vx = by_day(spy_max.iloc[-800:]), by_day(vix)
    df = pd.concat({"spy": spy, "vix": vx, "tlt": tlt, "hyg": hyg, "ief": ief}, axis=1).sort_index().ffill().dropna()
    raw = pd.DataFrame({
        "momentum": df.spy / df.spy.rolling(125).mean() - 1,
        "volatility": df.vix / df.vix.rolling(50).mean() - 1,
        "safe_haven": df.spy.pct_change(20) - df.tlt.pct_change(20),
        "junk": df.hyg.pct_change(20) - df.ief.pct_change(20),
    })
    rank = lambda w: ((w[:-1] < w[-1]).mean() + 0.5 * (w[:-1] == w[-1]).mean()) * 100   # where today sits in the past year
    scores = raw.rolling(253, min_periods=200).apply(rank, raw=True)
    scores["volatility"] = 100 - scores["volatility"]                                    # a jumpy VIX means fear
    scores["put_call"] = [pc_score(pc_by_day.get(d)) for d in scores.index]
    if pc_today is not None:
        scores.iloc[-1, scores.columns.get_loc("put_call")] = pc_score(pc_today)
    total = scores.mean(axis=1, skipna=True)
    total = total[scores[["momentum", "volatility", "safe_haven", "junk"]].notna().all(axis=1)].iloc[-260:]
    if total.empty:
        return None
    last, now = raw.iloc[-1], scores.iloc[-1]
    parts = [
        ("Market momentum", "momentum", f"S&P 500 (SPY) {abs(last.momentum):.1%} {'above' if last.momentum >= 0 else 'below'} its 125-day average"),
        ("Volatility", "volatility", f"VIX {abs(last.volatility):.0%} {'above' if last.volatility >= 0 else 'below'} its 50-day average"),
        ("Safe-haven demand", "safe_haven", f"stocks {last.safe_haven:+.1%} vs long Treasuries over 20 days"),
        ("Junk-bond demand", "junk", f"high-yield bonds {last.junk:+.1%} vs Treasuries over 20 days"),
        ("Put/call", "put_call", f"{pc_today:.2f} on SPY + QQQ options" if pc_today is not None else "not available"),
    ]
    ago = lambda n: r(float(total.iloc[-1 - n]), 0) if len(total) > n else None
    score = float(total.iloc[-1])
    return {
        "score": r(score, 0), "label": mood_word(score),
        "parts": [{"name": n, "score": r(now[k], 0), "label": mood_word(now[k]) if now[k] == now[k] else None, "detail": d}
                  for n, k, d in parts],
        "ago": {"prev": ago(1), "week": ago(5), "month": ago(21), "year": ago(len(total) - 1) if len(total) >= 250 else None},
        "chart": [[d, r(v, 0)] for d, v in total.items()],
    }


OUTAGE_PAUSE = 45      # seconds to wait before retrying when Yahoo is rate-limiting (HTTP 429 / "Invalid Crumb")
STALE_HOURS = 3        # market hours without an update before a failed run is reported (an email is sent)


def hours_behind(url, now=None):
    """Market hours since the live site last updated: nights and the time before today's open don't count."""
    now = now or datetime.now(timezone.utc)
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/data/index.json", timeout=20) as f:
            updated = datetime.fromisoformat(json.load(f)["updated"])
    except Exception:
        return None
    opened = now.replace(hour=13, minute=30, second=0, microsecond=0)      # 9:30 AM New York in summer; covers winter too
    return max(0.0, (now - max(updated, opened)).total_seconds() / 3600)


def keep_last_update(site_url, why, now=None):
    """Yahoo didn't answer. If the live site is recent, leave it as is and end quietly (no failure email);
    the next run, minutes later, tries again. Only a long outage fails the run, so it gets noticed."""
    behind = hours_behind(site_url, now) if site_url else None
    if behind is not None and behind < STALE_HOURS:
        print(f"::warning::{why}. The site keeps its last update and the next run tries again.")
        out = os.environ.get("GITHUB_OUTPUT")
        if out:
            with open(out, "a") as f:
                f.write("publish=false\n")
        return 0
    print(f"::error::{why}, and the site hasn't updated for "
          f"{'an unknown time' if behind is None else f'{behind:.1f} market hours'}.")
    return 1


def flaky(failed, tickers):
    """Stocks that failed for a reason a busy data source causes (not a bad ticker symbol)."""
    return [f["ticker"] for f in failed if f["ticker"] in tickers and
            (f["error"].startswith("couldn't be downloaded") or f["error"] == "has no listed options")]


def previous_history(url):
    if not url:
        return []
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/data/market.json", timeout=20) as f:
            return json.load(f).get("history", [])
    except Exception:
        return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "site", "data"))
    ap.add_argument("--site-url", default=os.environ.get("SITE_URL", ""))
    ap.add_argument("tickers", nargs="*")
    a = ap.parse_args()
    if a.tickers:
        tickers, bad_names = [t.upper() for t in a.tickers], []
    else:
        tickers, bad_names = watchlist()
    os.makedirs(os.path.join(a.out, "chains"), exist_ok=True)
    t0 = time.time()

    try:
        spy_closes = closes("SPY", "max")                   # needed first: every stock's beta uses it
    except Exception as e:
        return keep_last_update(a.site_url, f"Yahoo Finance didn't answer ({type(e).__name__})")
    summaries = []
    failed = [{"ticker": n, "error": "isn't a valid ticker symbol"} for n in bad_names]

    def job(tk):
        try:
            return tk, scan_ticker(tk, spy_closes), None
        except LookupError as e:                          # the ticker itself is the problem
            return tk, None, str(e)
        except Exception as e:                            # network trouble: say so, try again next run
            return tk, None, "couldn't be downloaded this time (" + type(e).__name__ + "); it will retry next update"

    with ThreadPoolExecutor(max_workers=TICKER_WORKERS + 1) as pool:
        mkt_future = pool.submit(market, previous_history(a.site_url), spy_closes)   # market data alongside the stocks
        results = list(pool.map(job, tickers))
        busy = flaky([{"ticker": tk, "error": err} for tk, _, err in results if err], tickers)
        if len(busy) > len(tickers) / 2:                  # most stocks failed at once: Yahoo is rate-limiting, not the stocks
            print(f"  {len(busy)} of {len(tickers)} stocks failed at once; Yahoo looks busy. Retrying in {OUTAGE_PAUSE}s",
                  file=sys.stderr)
            time.sleep(OUTAGE_PAUSE)
            again = dict((tk, (tk, res, err)) for tk, res, err in pool.map(job, busy))
            results = [again.get(tk, (tk, res, err)) for tk, res, err in results]
            still = sum(1 for tk in busy if again[tk][2])
            if still > len(tickers) / 2:                  # say what it really was, not "no listed options"
                results = [(tk, res, "couldn't be downloaded this time (Yahoo was busy); it will retry next update")
                           if err and tk in busy else (tk, res, err) for tk, res, err in results]
        for tk, res, err in results:
            if err:
                failed.append({"ticker": tk, "error": err})
                print(f"  ✗ {tk}: {err}", file=sys.stderr)
                continue
            summary, detail = res
            summaries.append(summary)
            with open(os.path.join(a.out, "chains", f"{tk}.json"), "w") as f:
                json.dump(detail, f, separators=(",", ":"))
            print(f"  {tk:6} {summary['below_ath']:+.0%} vs ATH  {summary['expirations']:3} expirations  {summary['contracts']:5} contracts")

        try:
            mkt = mkt_future.result()
        except Exception as e:
            return keep_last_update(a.site_url, f"Yahoo Finance didn't send the market data ({type(e).__name__})")
    if not summaries:                                       # nothing came through: don't publish an empty site
        return keep_last_update(a.site_url, f"Yahoo Finance didn't send any of the {len(tickers)} stocks")
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    today = date.today().isoformat()

    def save(name, obj):
        with open(os.path.join(a.out, name), "w") as f:
            json.dump(obj, f, separators=(",", ":"))

    save("market.json", {"updated": stamp, **mkt})
    prices = {s_["ticker"]: s_["price"] for s_ in summaries}
    try:                                                    # headlines are a bonus: never let them stop an update
        nws = news.build(summaries, news.previous(a.site_url))
        save("news.json", {"updated": stamp, **nws})
        print(f"news: {len(nws['items'])} stories, {sum(i['score'] >= 3 for i in nws['items'])} important, "
              f"{len(nws['moving'])} stocks moving unusually")
    except Exception as e:
        print("  news skipped:", type(e).__name__, e, file=sys.stderr)
        nws = {"items": []}
    try:                                                    # earnings check (report dates fetched once a day)
        earn = earnings.build([s_["ticker"] for s_ in summaries], STOCK_CLOSES, STOCK_CHAINS, prices,
                              earnings.previous(a.site_url))
        save("earnings.json", {"updated": stamp, **earn})
        for s_ in summaries:
            e = earn["stocks"].get(s_["ticker"])
            if e:
                s_["earn"] = {k: e.get(k) for k in ("next", "days", "typical", "implied", "read")}
        print(f"earnings: {len(earn['stocks'])} stocks, {sum(1 for e in earn['stocks'].values() if (e.get('days') or 99) <= 30)} reporting within 30 days")
    except Exception as e:
        print("  earnings skipped:", type(e).__name__, e, file=sys.stderr)
        earn = {"stocks": {}}
    try:                                                    # history check: a bonus too, never fatal
        prev = history.previous(a.site_url)
        df, feat = history.market_frame(closes)
        hm = history.market(df, feat)
        bt = prev.get("backtest") if isinstance(prev.get("backtest"), dict) else None
        if not bt or bt.get("date") != today:               # the replay changes at most once a day
            bt = {"date": today, **history.backtest_verdicts(df, feat)}
        lights = history.warning_lights(closes)
        hs = history.stocks(STOCK_CLOSES, df["vix"], nws["items"], earn["stocks"])      # VIX already downloaded
        prev_log = []
        try:
            with urllib.request.urlopen(a.site_url.rstrip("/") + "/data/log.json", timeout=20) as f:
                prev_log = json.load(f).get("log", [])
        except Exception:
            pass
        ivs = {s_["ticker"]: s_.get("atm_iv") for s_ in summaries}
        log, card = history.scorecard(prev_log, hm["verdict"], hm["today"]["spx"], hs["top"], prices, ivs)
        save("log.json", {"updated": stamp, "log": log})
        ranks = history.iv_rank(log, ivs)
        for s_ in summaries:
            o = hs["all"].get(s_["ticker"])
            if o:
                s_["hist"] = o
            if s_["ticker"] in ranks:
                s_["iv_rank"] = ranks[s_["ticker"]]
        save("history.json", {"updated": stamp, "market": hm, "lights": lights, "backtest": bt, "scorecard": card, "stocks": hs})
        print(f"history: {hm['verdict_text']} ({hm['n_episodes']} past episodes like today); top setups {[o['ticker'] for o in hs['top']]}; "
              f"lights {[(l['name'], l['level']) for l in lights]}")
    except Exception as e:
        print("  history check skipped:", type(e).__name__, e, file=sys.stderr)
    save("index.json", {"updated": stamp, "stocks": sorted(summaries, key=lambda s_: s_["below_ath"]), "failed": failed,
                        "seconds": round(time.time() - t0)})      # written last: the page polls it to spot a new update
    print(f"{len(summaries)} stocks, {len(failed)} failed, {time.time() - t0:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
