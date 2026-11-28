// scripts/fetch-prices.mjs
// Runs via GitHub Actions weekdays after market close (~4:10pm ET).
// Fetches daily OHLCV history (Yahoo Finance primary, Stooq CSV fallback) for
// universe30 + watchlist + SPY, QQQ, ^VIX, ^VIX3M. Validates data before committing.
import fs from 'node:fs';
import path from 'node:path';

const WATCHLIST_PATH = path.resolve('data/watchlist.json');
const OUT_PATH = path.resolve('data/prices.json');
const MIN_SUCCESS_RATIO = 0.80; // Require at least 80% of tickers to succeed
const MAX_ABS_DAILY_JUMP = 0.45; // Reject absurd >45% single-day jumps (except VIX)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d&includeAdjustedClose=true`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (StockSignaler-GHA/2.0)' }
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const json = await res.json();
  const r = json?.chart?.result?.[0];
  if (!r || !r.timestamp || !r.indicators?.quote?.[0]) throw new Error('Yahoo empty payload');
  const q = r.indicators.quote[0];
  const adj = r.indicators.adjclose?.[0]?.adjclose || q.close;
  const rows = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const c = q.close[i];
    if (c == null || Number.isNaN(c) || c <= 0) continue;
    const d = new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10);
    rows.push({
      d,
      o: +(q.open[i] ?? c).toFixed(4),
      h: +(q.high[i] ?? c).toFixed(4),
      l: +(q.low[i] ?? c).toFixed(4),
      c: +c.toFixed(4),
      ac: +(adj[i] ?? c).toFixed(4),
      v: Math.round(q.volume[i] ?? 0)
    });
  }
  return { source: 'yahoo', rows };
}

async function fetchStooq(symbol) {
  // Stooq uses .us suffix for US equities and ^vix for VIX (VIX3M not always on Stooq)
  const stooqSym = symbol.startsWith('^') ? symbol.toLowerCase() : `${symbol.toLowerCase()}.us`;
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'StockSignaler-GHA/2.0' } });
  if (!res.ok) throw new Error(`Stooq HTTP ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split('\n');
  if (lines.length < 30 || lines[0].toLowerCase().includes('no data')) {
    throw new Error('Stooq insufficient data');
  }
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const [d, o, h, l, c, v] = lines[i].split(',');
    const close = parseFloat(c);
    if (!d || Number.isNaN(close) || close <= 0) continue;
    rows.push({
      d,
      o: +(parseFloat(o) || close).toFixed(4),
      h: +(parseFloat(h) || close).toFixed(4),
      l: +(parseFloat(l) || close).toFixed(4),
      c: +close.toFixed(4),
      ac: +close.toFixed(4),
      v: Math.round(parseFloat(v) || 0)
    });
  }
  // Keep last ~504 trading days (~2y)
  return { source: 'stooq', rows: rows.slice(-504) };
}

function validateSeries(symbol, rows) {
  if (!rows || rows.length < 60) return { ok: false, reason: 'Too few bars (<60)' };
  const isVolIndex = symbol.startsWith('^VIX');
  const maxJump = isVolIndex ? 1.20 : MAX_ABS_DAILY_JUMP;
  // Check last 10 bars for absurd jumps / bad ticks
  const recent = rows.slice(-10);
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1].c;
    const curr = recent[i].c;
    const pct = Math.abs(curr - prev) / prev;
    if (pct > maxJump) {
      return { ok: false, reason: `Absurd jump ${(pct * 100).toFixed(1)}% on ${recent[i].d}` };
    }
  }
  return { ok: true };
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(WATCHLIST_PATH, 'utf8'));
  const tickers = Array.from(new Set([
    ...(cfg.universe30 || []),
    ...(cfg.watchlist || []),
    ...(cfg.benchmarks || ['SPY', 'QQQ', '^VIX', '^VIX3M'])
  ]));

  let prevData = { tickers: {} };
  if (fs.existsSync(OUT_PATH)) {
    try { prevData = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')); } catch {}
  }

  const outTickers = {};
  let successCount = 0;
  let staleCount = 0;

  for (const sym of tickers) {
    let fetched = null;
    let errMsg = '';
    try {
      fetched = await fetchYahoo(sym);
      const v = validateSeries(sym, fetched.rows);
      if (!v.ok) throw new Error(`Validation failed: ${v.reason}`);
    } catch (e1) {
      errMsg = e1.message;
      try {
        await sleep(300);
        fetched = await fetchStooq(sym);
        const v2 = validateSeries(sym, fetched.rows);
        if (!v2.ok) throw new Error(`Stooq validation failed: ${v2.reason}`);
      } catch (e2) {
        errMsg = `${errMsg} | ${e2.message}`;
        fetched = null;
      }
    }

    if (fetched) {
      successCount++;
      outTickers[sym] = {
        stale: false,
        source: fetched.source,
        lastDate: fetched.rows[fetched.rows.length - 1].d,
        bars: fetched.rows
      };
    } else if (prevData.tickers?.[sym]) {
      staleCount++;
      outTickers[sym] = {
        ...prevData.tickers[sym],
        stale: true,
        error: errMsg
      };
      console.warn(`[STALE] ${sym}: kept previous data (${errMsg})`);
    } else {
      console.error(`[FAIL] ${sym}: no previous data (${errMsg})`);
    }
    await sleep(200);
  }

  const ratio = successCount / tickers.length;
  console.log(`Fetched ${successCount}/${tickers.length} (${(ratio * 100).toFixed(1)}%), stale=${staleCount}`);
  if (ratio < MIN_SUCCESS_RATIO) {
    console.error(`Aborting commit: success ratio ${(ratio * 100).toFixed(1)}% < ${(MIN_SUCCESS_RATIO * 100)}%`);
    process.exit(1);
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'github-actions-same-origin',
    universe30: cfg.universe30,
    watchlist: cfg.watchlist,
    sectorMap: cfg.sectorMap || {},
    earningsDates: cfg.earningsDates || {},
    stats: { total: tickers.length, fresh: successCount, stale: staleCount },
    tickers: outTickers
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload));
  console.log(`Wrote ${OUT_PATH}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
