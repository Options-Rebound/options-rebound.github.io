# Options Rebound

Finds beaten-down call options that pay the most if a stock rebounds, and shows what you lose if it doesn't.

**Site:** https://options-rebound.github.io

- **Rebound board:** each stock's best call for a rebound you choose (+20% / +30% / +50% / back to the all-time high, within 1–6 months), ranked by what it pays if the stock only gets halfway there. Tick up to 2 to plan a play with a budget, compared with buying the same stocks.
- **Explorer:** any tracked ticker, every expiration and strike, Greeks (delta, gamma, theta, vega), a what-if table and payoff chart with sliders for time and implied volatility, and the time-decay curve.
- **Portfolio:** the efficient frontier for your holdings plus the watchlist (`portfolio/holdings.json`, caps by volatility tier), the optimized mix vs yours and the S&P 500, and a core + satellite plan that pairs the core with the Board's best calls.
- **News:** headlines for every tracked stock plus market-wide stories, refreshed with each update and kept 3 days. "Market-moving" filters to earnings, analyst calls, deals, legal/regulatory news, offerings and buybacks, leadership changes and approvals (listicles pushed down), and a "moving unusually today" box shows stocks moving more than 2× their usual daily move with their top story. Rules live in `scanner/news.py`.
- **Market:** a 0–100 **market mood** gauge (extreme fear … extreme greed) with its 1-year history, plus VIX, S&P 500 distance from its high, market and per-stock put/call ratios.

## History check
`scanner/history.py`, rerun with every update from free daily prices. **Market:** every trading day since 1990 is
described by VIX, VIX vs its 50-day average, the S&P 500's distance from its high and its 125-day trend; the days most
like today are grouped into separate episodes (each counts once) and the S&P 500's returns 1/3/6/12 months later are
compared with an ordinary day → "buying zone", "hold" or "be patient", with a confidence level. **Top 5 setups:** the
same idea on each tracked stock's own history (distance below its high, 3-month trend, market fear), ranked by the
typical 6-month result × how often it rose (at least 4 episodes, 60% rising), flagged for upcoming earnings, negative
news and leveraged ETFs. Historical odds, not forecasts.

Also: a **track record** (the verdict replayed weekly since 1995 with only data known at the time; its "buying zone"
calls have *not* beaten an average week, so the page presents it as context, not a timing signal), a **live scorecard**
(each day's verdict and top 5 logged in `data/log.json` and measured as time passes), **warning lights** (credit stress,
yield curve, VIX term structure, market breadth), 6- and 12-month odds for every stock on the Board, an **options
price check** (implied vol vs the stock's own history; true IV rank once 60 days are logged) and an **earnings check**
(`scanner/earnings.py`: usual earnings-day move vs the move options price in, with ordinary volatility removed).

## Backtest
Runs **in your browser** (`site/bt-worker.js`, a Web Worker) on 10 years of daily prices the scanner publishes for
the S&P 500, Nasdaq-100, your holdings, watchlist and `portfolios/*.json` lists (`scanner/prices.py` → `data/px/`,
one small file per stock, fetched only for the stocks you test). On the Backtest tab you can create, edit, duplicate
and delete portfolios of up to 100 stocks (with optional weights), saved in your browser and exportable/importable
as JSON, test them at 20/40/60/80/100 names, compare up to 4 portfolio × strategy picks, and download results as
Excel (`site/xlsx-lite.js`, no third-party code), a PDF report (the browser's Save as PDF) or chart PNGs.

Walk-forward: every quarter each strategy picks weights from the previous 2 years only, holds them (drifting) until
the next quarter, pays 0.10% on turnover. Strategies: your weights, equal weight, inverse volatility, min volatility,
max Sharpe, max Sortino, min CVaR, max Calmar, Monte Carlo resampled max Sharpe. Metrics (out of sample): annual
return, volatility, Sharpe, Sortino, Calmar, max drawdown, VaR/CVaR 95%, beta, alpha, HHI, effective N, Omega, pain
ratio, skewness, excess kurtosis, turnover. `scanner/backtest.py` is the Python reference implementation the browser
engine was checked against (identical results for 6 strategies; within a few hundredths of Sharpe for the 3 that use
iterative or random solvers). A list picked today carries hindsight bias; compare strategies with each other.

## Market mood
Our own fear/greed gauge, in the spirit of CNN's Fear & Greed Index (similar direction, not the same numbers).
Five signals are each ranked against their own past year (0 = most fearful reading of the year, 100 = most greedy), then averaged:
market momentum (SPY vs its 125-day average), volatility (VIX vs its 50-day average), safe-haven demand (SPY minus
long Treasuries TLT over 20 days), junk-bond demand (HYG minus IEF over 20 days) and put/call (SPY + QQQ options, fixed scale).
CNN's two NYSE breadth signals need exchange data Yahoo doesn't provide, so they're left out.
Bands: 0–24 extreme fear · 25–44 fear · 45–55 neutral · 56–75 greed · 76–100 extreme greed.

## How it works
`scanner/scan.py` (Python, yfinance) downloads prices, all-time highs and every option chain, in parallel threads,
and writes small JSON files to `site/data/`. A GitHub Action runs it every 15 minutes during market hours and
publishes `site/` to GitHub Pages. All pricing math (Black-Scholes, Greeks, scenarios) runs in the browser.

## Keeping prices fresh
GitHub's built-in schedule is best effort (runs can be late or skipped), so a small Google Apps Script
(`tools/apps-script-trigger.gs`) starts the update every 5 minutes during market hours. Setup steps are at the top
of that file. The site also checks for new data every 2 minutes while it's open.

## Watchlist
One file per ticker in `watchlist/` (the file name is the ticker). Add one from the site's Explorer ("Track …"),
or create a file here on GitHub. Tickers that don't exist or have no options are skipped and shown with a reason.

## Run it on your computer
```
pip install --require-hashes -r scanner/requirements.txt
python scanner/scan.py
python -m http.server --directory site 8000   # open http://localhost:8000
```

Prices are about 15 minutes delayed (Yahoo Finance). Model estimates, not investment advice.

## Dependencies
`scanner/requirements.in` lists the packages the scanner uses; `scanner/requirements.txt` is the lock: every package
(including the ones they pull in) at an exact version with its sha256 hashes, so a tampered or swapped download is
refused. GitHub installs prebuilt wheels only with `--require-hashes`. After editing `requirements.in`, run
`tools/lock-deps.sh` (needs Python 3.12); Dependabot refreshes the lock in its weekly pull requests.

## Share

![QR code to options-rebound.github.io](brand/qr-options-rebound.png)

QR codes (print, gold-on-black, SVG) and the logo are in [`brand/`](brand/).
