#!/usr/bin/env python3
"""Daily price history for the in-browser backtester (site/bt-worker.js), writing data/px/.

Universe: S&P 500 + Nasdaq-100 members (universe/*.csv, refreshed by tools/update-universe.py), your holdings,
the watchlist, any portfolios/*.json list, plus SPY (the benchmark).

- data/px/_index.json   the trading-day calendar (10 years), every ticker with its name and first day of data
- data/px/<TICKER>.json  that ticker's adjusted closes on the calendar (null before it started trading)
The browser only downloads the files for the stocks in the lists you test (about 8 KB each, compressed).
Yahoo is asked once a day; other runs copy today's already-published files back from the site.
"""
import csv
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date

import pandas as pd
import yfinance as yf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VALID = re.compile(r"^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$")
YEARS, CHUNK = 10, 100


def universe():
    names = {}
    for f in ("sp500.csv", "nasdaq100.csv"):
        p = os.path.join(ROOT, "universe", f)
        if os.path.exists(p):
            for row in csv.DictReader(open(p)):
                t = row["ticker"].strip().upper()
                if VALID.match(t):
                    names.setdefault(t, row.get("name", "")[:80])
    extra = set(json.load(open(os.path.join(ROOT, "portfolio", "holdings.json")))["weights"])
    extra |= {f.strip().upper() for f in os.listdir(os.path.join(ROOT, "watchlist")) if not f.startswith(".")}
    d = os.path.join(ROOT, "portfolios")
    for f in os.listdir(d) if os.path.isdir(d) else []:
        if f.endswith(".json") and os.path.getsize(os.path.join(d, f)) <= 64_000:
            try:
                extra |= {str(t).strip().upper() for t in json.load(open(os.path.join(d, f))).get("tickers", [])[:100]}
            except (ValueError, AttributeError):
                pass
    for t in extra | {"SPY", "QQQ"}:
        t = t.upper()
        if VALID.match(t):
            names.setdefault(t, "")
    return names


def reuse(site, key, out):
    """Copy today's already-published files back from the site (much faster than asking Yahoo again)."""
    base = site.rstrip("/") + "/data/px/"
    with urllib.request.urlopen(base + "_index.json", timeout=20) as f:
        idx = json.load(f)
    if idx.get("key") != key:
        return False

    def get(t):
        with urllib.request.urlopen(base + t + ".json", timeout=20) as f:
            return t, f.read()
    with ThreadPoolExecutor(max_workers=32) as pool:            # network-bound: many at once
        files = list(pool.map(get, idx["tickers"]))
    for t, body in files:
        json.loads(body)                                        # must be valid JSON, or we rebuild
        open(os.path.join(out, t + ".json"), "wb").write(body)
    json.dump(idx, open(os.path.join(out, "_index.json"), "w"), separators=(",", ":"))
    return True


def build(names, key, out):
    tickers = sorted(names)
    frames = []
    for i in range(0, len(tickers), CHUNK):                     # yfinance downloads each chunk with its own threads
        part = yf.download(tickers[i:i + CHUNK], period=f"{YEARS}y", auto_adjust=True, progress=False, threads=True)["Close"]
        frames.append(part if isinstance(part, pd.DataFrame) else part.to_frame(tickers[i]))
    px = pd.concat(frames, axis=1)
    px.index = pd.to_datetime([d.date() for d in px.index])
    px = px[~px.index.duplicated(keep="last")]
    px = px.loc[px["SPY"].notna()]                              # the trading calendar = days SPY traded
    px = px.dropna(axis=1, how="all")
    dates = [d.strftime("%Y-%m-%d") for d in px.index]
    index = {}
    for t in px.columns:
        col = px[t]
        first = int(col.notna().values.argmax())
        vals = [None if pd.isna(v) else float(f"{v:.6g}") for v in col.values]
        if sum(v is not None for v in vals) < 60:
            continue
        with open(os.path.join(out, t + ".json"), "w") as f:
            json.dump(vals, f, separators=(",", ":"))
        index[t] = {"n": names.get(t, ""), "f": first}
    try:                                                        # 3-month T-bill yield, for Sharpe and alpha
        irx = yf.Ticker("^IRX").history(period=f"{YEARS}y")["Close"].dropna() / 100
        irx.index = pd.to_datetime([d.date() for d in irx.index])
        rf = [round(float(v), 5) for v in irx.reindex(px.index).ffill().bfill().values]
    except Exception:
        rf = [0.04] * len(dates)
    json.dump({"date": date.today().isoformat(), "key": key, "dates": dates, "rf": rf, "tickers": index},
              open(os.path.join(out, "_index.json"), "w"), separators=(",", ":"))
    return len(index), sorted(set(names) - set(index))


def publish_lists(out):
    """The ready-made lists (holdings with weights, watchlist, portfolios/*.json) as starting points on the site."""
    import backtest                                             # same reading and checks as the Python backtester
    lists = [{"id": l["id"], "name": l["name"], "tickers": l["tickers"],
              "weights": {t: w for t, w in (l.get("weights") or {}).items() if t in l["tickers"]} or None}
             for l in backtest.load_lists()]
    json.dump({"lists": lists}, open(os.path.join(out, "_lists.json"), "w"), separators=(",", ":"))


def main(out_dir):
    t0 = time.time()
    out = os.path.join(out_dir, "px")
    os.makedirs(out, exist_ok=True)
    publish_lists(out)
    names = universe()
    key = hashlib.sha256(json.dumps([date.today().isoformat(), sorted(names)]).encode()).hexdigest()[:16]
    site = os.environ.get("SITE_URL", "")
    if site:
        try:
            if reuse(site, key, out):
                print(f"prices: {len(names)} tickers reused from the site ({time.time() - t0:.0f}s)")
                return
        except Exception as e:
            print(f"  prices: couldn't reuse the published files ({type(e).__name__}); downloading", file=sys.stderr)
    n, missing = build(names, key, out)
    print(f"prices: {n} tickers, 10 years daily ({time.time() - t0:.0f}s)"
          + (f"; no data for {', '.join(missing[:12])}" if missing else ""))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "site", "data"))
