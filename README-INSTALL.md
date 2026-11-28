# StockSignaler v2 Upgrade Package

## 1. Upload to GitHub Repo Root
Upload all files and folders inside this zip to your repo root (next to `index.html`). Keep `.github/workflows/`, `scripts/`, `data/`, and `cloudflare-worker/`.

## 2. Wire into `index.html` (2 lines)
In `index.html`, inside `<head>` (after `signaler-theme.css`):
```html
<link rel="stylesheet" href="./signaler-v2-theme.css">
```
Before `</body>` (after `signaler-ui.js`):
```html
<script src="./signaler-v2-engine.js" defer></script>
```

## 3. Enable Daily Prices & Scan Workflow
1. Repo -> **Actions** -> **Daily Price Fetch & Signal Scan** -> **Run workflow**.
2. Confirm `data/prices.json` and `data/signals-today.json` appear in your repo.
3. Because this runs at 4:10pm ET, `paper-trade.yml` (4:25pm ET) will automatically read `data/signals-today.json`.

## 4. Run Local Backtest Audit (2021 -> Today)
```bash
pip install pandas numpy requests
python scripts/backtest_audit.py
git add data/backtest.json && git commit -m "Add audited 2021-2026 backtest.json" && git push
```

## 5. Optional: Cloudflare Worker for Live Ticker / ORB (#6)
1. Create a free Cloudflare account -> **Workers & Pages** -> **Create Worker**.
2. Paste `cloudflare-worker/proxy-worker.js` and click **Deploy**.
3. Copy your `*.workers.dev` URL into `WORKER_URL` at the top of `signaler-v2-engine.js`.
