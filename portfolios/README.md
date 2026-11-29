# Backtest lists

Easiest: build and edit portfolios right on the site (Backtest tab → New portfolio); they are saved in your
browser and can be exported/imported. Files here are an alternative that shows up for everyone as a ready-made list.

Each `.json` file here becomes a list in the site's **Backtest** tab (alongside your holdings and the watchlist):

```json
{ "name": "My tech list", "tickers": ["NVDA", "AMD", "AVGO"], "weights": { "NVDA": 0.4, "AMD": 0.3, "AVGO": 0.3 } }
```

- Up to 100 tickers (extra ones are ignored); the backtest runs the first 20, 40, 60, 80 and 100.
- `weights` is optional; when given, "Your weights" is tested too.
- Tickers that aren't valid symbols or have no Yahoo prices are skipped and listed on the site.
- Results refresh within a few minutes of a change (and once a day otherwise).
