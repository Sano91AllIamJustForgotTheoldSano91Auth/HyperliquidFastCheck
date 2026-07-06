# Hyperliquid Fast Check

Flip through every Hyperliquid perp's weekly / daily / 2h candles like flashcards. Pure static HTML/CSS/JS, no build step, no backend — talks directly to the Hyperliquid public API (CORS is open) and renders with [Lightweight Charts](https://tradingview.github.io/lightweight-charts/) via CDN.

## Run locally

Any static file server works (needs to be HTTP, not `file://`, so `fetch()` behaves):

```
python -m http.server 8000
```

Then open http://localhost:8000.

## How it works

- On load, fetches the full perp universe (`type: meta`), filters out delisted assets, then loads 500 candles each of `1w`/`1d`/`2h` for the first 20 tokens.
- The first token renders as soon as its own 3 requests resolve — it doesn't wait for the other 19, which load in the background.
- Left/right arrows (or arrow keys) step through tokens. Data is cached per-token in memory, so switching between already-fetched tokens is instant with zero flicker (charts stay mounted, only `setData()` is called).
- When you get within 5 tokens of the edge of what's been fetched, the next 10 tokens are fetched in the background automatically, so you should never hit a wall and wait.
- All candle requests go through a concurrency-limited queue (6 at a time) with retry/backoff, well under Hyperliquid's rate limit.

## Deploy to GitHub Pages

1. Create a new GitHub repo (or use an existing one).
2. Push these files (`index.html`, `style.css`, `app.js`) to the repo, e.g. on `main`.
3. In the repo settings → **Pages**, set source to "Deploy from a branch", branch `main`, folder `/ (root)`.
4. Wait a minute for it to build — your site will be live at `https://<username>.github.io/<repo>/`.

No secrets, no server, no build pipeline needed — it's just static files calling a public CORS-enabled API from the browser.
