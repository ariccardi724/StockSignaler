// scripts/run-scan.mjs
// Reads data/prices.json, evaluates Signals #1-#5 (daily) + Market Regime,
// applies Signal #3 earnings/SPY>200d/$vol gates and #4/#5 confluence ranking,
// and writes data/signals-today.json in the exact format paper-trade.mjs expects:
// [{"signal":3,"ticker":"AAPL","hold":5,"confluence":82,"sizePct":8.5,"regime":"Risk-on"}]
import fs from 'node:fs';
import path from 'node:path';

const PRICES_PATH = path.resolve('data/prices.json');
const OUT_PATH = path.resolve('data/signals-today.json');

const sma = (arr, n) => arr.length < n ? null : arr.slice(-n).reduce((a, b) => a + b, 0) / n;
function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  const rs = losses === 0 ? 100 : (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}
function atr(bars, period = 14) {
  if (bars.length <= period) return null;
  let sum = 0;
  for (let i = bars.length - period; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - bars[i - 1].c),
      Math.abs(bars[i].l - bars[i - 1].c)
    );
    sum += tr;
  }
  return sum / period;
}

function hasEarningsInsideHold(ticker, lastDate, holdDays, earningsMap) {
  const ed = earningsMap?.[ticker];
  if (!ed) return false;
  const d0 = new Date(lastDate);
  const dE = new Date(ed);
  const diffDays = (dE - d0) / 86400000;
  return diffDays >= 0 && diffDays <= Math.ceil(holdDays * 1.5);
}

function computeRegime(data) {
  const spyBars = data.tickers?.SPY?.bars || [];
  const spyCloses = spyBars.map(b => b.c);
  const spyClose = spyCloses.at(-1) || 0;
  const spy200 = sma(spyCloses, 200) || spyClose;
  const spyAbove200 = spyClose > spy200;

  const vix = data.tickers?.['^VIX']?.bars?.at(-1)?.c ?? 18;
  const vix3m = data.tickers?.['^VIX3M']?.bars?.at(-1)?.c ?? 20;
  const termRatio = vix3m > 0 ? vix / vix3m : 1;

  let above50 = 0, counted = 0;
  for (const sym of (data.universe30 || [])) {
    const b = data.tickers?.[sym]?.bars;
    if (!b || b.length < 50) continue;
    const c = b.map(x => x.c);
    counted++;
    if (c.at(-1) > sma(c, 50)) above50++;
  }
  const breadth = counted ? (above50 / counted) * 100 : 50;

  let label = 'Pullback';
  if (spyAbove200 && vix < 20 && termRatio < 1.0 && breadth >= 55) label = 'Risk-on';
  else if (!spyAbove200 || vix >= 28 || termRatio >= 1.05 || breadth < 35) label = 'Stress';

  return { label, spyAbove200, vix, vix3m, termRatio, breadth };
}

function main() {
  if (!fs.existsSync(PRICES_PATH)) {
    console.error('data/prices.json not found. Run fetch-prices.mjs first.');
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(PRICES_PATH, 'utf8'));
  const regime = computeRegime(data);
  const candidates = [];
  const tickers = Array.from(new Set([...(data.universe30 || []), ...(data.watchlist || [])]));

  // Position sizing constraints (no stops on daily signals)
  const MAX_CONCURRENT = 6;
  const MAX_SECTOR_EXPOSURE = 2;
  const MAX_LOSS_PER_TRADE_PCT = 1.5; // 1.5% equity risk proxy via 2*ATR sizing

  for (const sym of tickers) {
    const entry = data.tickers?.[sym];
    if (!entry || entry.stale || !entry.bars || entry.bars.length < 65) continue;
    const bars = entry.bars;
    const closes = bars.map(b => b.c);
    const last = bars.at(-1);
    const close = last.c;
    const avgDolVol = bars.slice(-20).reduce((s, b) => s + b.c * b.v, 0) / 20;
    const atr14 = atr(bars, 14) || close * 0.02;
    const atrPct = atr14 / close;
    // ATR-based position size: target risk / (2 * ATR%) capped at 15% of account
    const sizePct = Math.min(15, Math.max(3, +(MAX_LOSS_PER_TRADE_PCT / (2 * atrPct)).toFixed(1)));

    const r14 = rsi(closes, 14);
    const r2 = rsi(closes, 2);
    const ma200 = sma(closes, 200);
    const ma20 = sma(closes, 20);
    const std20 = Math.sqrt(closes.slice(-20).reduce((s, x) => s + (x - ma20) ** 2, 0) / 20);
    const bbLower = ma20 - 2 * std20;
    const low63 = Math.min(...closes.slice(-64, -1));

    // Signal #3: 5% below 63d low + SPY>200d gate + $20M dollar-vol + no earnings inside 5d hold
    const s3Fired = close <= low63 * 0.95;
    if (s3Fired && regime.spyAbove200 && regime.label !== 'Stress' && avgDolVol >= 20_000_000 && !hasEarningsInsideHold(sym, last.d, 5, data.earningsDates)) {
      candidates.push({ signal: 3, ticker: sym, hold: 5, confluence: 75, sizePct, sector: data.sectorMap?.[sym] || 'Other', regime: regime.label });
    }

    // Signal #4 & #5: Oversold-Bounce Family with Confluence Score
    const s4Fired = r2 !== null && r2 < 5 && (ma200 ? close > ma200 : true);
    const s5Fired = close < bbLower && r14 !== null && r14 < 30;
    if (s4Fired || s5Fired) {
      let score = 0;
      if (s4Fired) score += 45;
      if (s5Fired) score += 40;
      if (ma200 && close > ma200) score += 10;
      if (regime.label === 'Risk-on') score += 5;
      candidates.push({
        signal: s4Fired ? 4 : 5,
        ticker: sym,
        hold: 5,
        confluence: score,
        sizePct,
        sector: data.sectorMap?.[sym] || 'Other',
        regime: regime.label
      });
    }
  }

  // Rank by confluence descending & enforce max concurrent + sector cap
  candidates.sort((a, b) => b.confluence - a.confluence);
  const selected = [];
  const sectorCounts = {};
  for (const c of candidates) {
    if (selected.length >= MAX_CONCURRENT) break;
    const sc = sectorCounts[c.sector] || 0;
    if (sc >= MAX_SECTOR_EXPOSURE) continue;
    sectorCounts[c.sector] = sc + 1;
    selected.push(c);
  }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(selected, null, 2));
  console.log(`Regime=${regime.label} | Wrote ${selected.length} signals to ${OUT_PATH}`);
}

main();
