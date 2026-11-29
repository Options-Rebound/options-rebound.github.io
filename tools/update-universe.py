#!/usr/bin/env python3
"""Refresh universe/*.csv (S&P 500 and Nasdaq-100 members) from Wikipedia. Run occasionally; the scanner
publishes daily prices for these plus your holdings, watchlist and portfolios/*.json lists."""
import csv
import io
import os
import re
import ssl
import urllib.request

import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VALID = re.compile(r"^[A-Z][A-Z0-9]{0,5}(-[A-Z]{1,2})?$")
SOURCES = {
    "sp500": "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
    "nasdaq100": "https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies",
}
TICKER_COLS, NAME_COLS = ("Symbol", "Ticker"), ("Security", "Company", "Name")


def fetch(url):
    try:                                     # verify HTTPS with certifi's CA bundle when the system has none
        import certifi
        ctx = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        ctx = ssl.create_default_context()
    req = urllib.request.Request(url, headers={"User-Agent": "options-rebound-universe/1.0"})
    with urllib.request.urlopen(req, timeout=30, context=ctx) as f:
        return f.read().decode("utf-8")


for name, url in SOURCES.items():
    tables = pd.read_html(io.StringIO(fetch(url)))
    t = next(t for t in tables if len(t) > 90 and any(c in t.columns for c in TICKER_COLS) and any(c in t.columns for c in NAME_COLS))
    tcol = next(c for c in TICKER_COLS if c in t.columns)
    ncol = next(c for c in NAME_COLS if c in t.columns)
    rows = sorted({(str(s).strip().replace(".", "-").upper(), str(n).strip()) for s, n in zip(t[tcol], t[ncol])})
    rows = [(s, n) for s, n in rows if VALID.match(s)]
    with open(os.path.join(ROOT, "universe", f"{name}.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["ticker", "name"])
        w.writerows(rows)
    print(f"{name}: {len(rows)} tickers")
