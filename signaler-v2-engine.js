// signaler-v2-engine.js
// Drop-in module loaded AFTER signaler-addons.js and signaler-ui.js.
// Reads same-origin data/prices.json & data/backtest.json (zero allorigins/corsproxy).
(function () {
  const WORKER_URL = ''; // Optional: set to your Cloudflare Worker URL for live ticker / ORB #6 lookups
  const BACKUP_REMINDER_DAYS = 14;

  const sma = (arr, n) => arr.length < n ? null : arr.slice(-n).reduce((a, b) => a + b, 0) / n;
  function rsi(closes, period = 14) {
    if (closes.length <= period) return null;
    let g = 0, l = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      if (d >= 0) g += d; else l -= d;
    }
    const rs = l === 0 ? 100 : (g / period) / (l / period);
    return 100 - 100 / (1 + rs);
  }

  // Signal #1 RSI sizing band rule (complete coverage)
  function s1RsiSizing(r) {
    if (r == null) return { band: 'N/A', size: '0% (No data)' };
    if (r < 25) return { band: '<25', size: '125% (Oversold boost, cap at max risk)' };
    if (r < 30) return { band: '25-30', size: '100% (Full size)' };
    if (r < 35) return { band: '30-35', size: '50% (Half size)' };
    if (r <= 45) return { band: '35-45', size: '0% (Skip)' };
    return { band: '>45', size: '0% (No dip — skip)' };
  }

  async function loadSameOriginPrices() {
    const res = await fetch('./data/prices.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('data/prices.json not found yet');
    return res.json();
  }

  function renderFreshnessChip(prices) {
    const header = document.querySelector('header') || document.body.firstElementChild;
    if (!header || document.getElementById('ss-fresh-chip')) return;
    const chip = document.createElement('span');
    chip.id = 'ss-fresh-chip';
    chip.className = 'ss-fresh-chip';
    const dt = prices?.generatedAt ? new Date(prices.generatedAt).toLocaleString() : 'Not loaded';
    const stale = prices?.stats?.stale || 0;
    chip.textContent = `Data: ${dt} | Source: Same-Origin JSON${stale ? ` (${stale} stale)` : ''}`;
    header.appendChild(chip);
  }

  function renderMarketRegime(prices) {
    const spy = prices.tickers?.SPY?.bars || [];
    const spyCloses = spy.map(b => b.c);
    const spyLast = spyCloses.at(-1) || 0;
    const spy200 = sma(spyCloses, 200) || spyLast;
    const spyDist = spy200 ? ((spyLast / spy200 - 1) * 100) : 0;

    const vix = prices.tickers?.['^VIX']?.bars?.at(-1)?.c ?? 0;
    const vix3m = prices.tickers?.['^VIX3M']?.bars?.at(-1)?.c ?? 0;
    const ratio = vix3m > 0 ? vix / vix3m : 1;

    let above50 = 0, total = 0;
    for (const sym of (prices.universe30 || [])) {
      const b = prices.tickers?.[sym]?.bars;
      if (!b || b.length < 50) continue;
      total++;
      const c = b.map(x => x.c);
      if (c.at(-1) > sma(c, 50)) above50++;
    }
    const breadth = total ? (above50 / total * 100) : 0;

    let regime = 'Pullback';
    if (spyLast > spy200 && vix < 20 && ratio < 1.0 && breadth >= 55) regime = 'Risk-on';
    else if (spyLast <= spy200 || vix >= 28 || ratio >= 1.05 || breadth < 35) regime = 'Stress';

    const host = document.getElementById('ss-regime-host') || (() => {
      const d = document.createElement('section');
      d.id = 'ss-regime-host';
      d.className = 'ss-regime-bar';
      const anchor = document.querySelector('main') || document.body;
      anchor.prepend(d);
      return d;
    })();

    host.innerHTML = `
      <div class="ss-regime-label">
        <span>Market Regime: <strong>${regime}</strong> ${regime === 'Stress' ? '(Signal #3 Gated OFF)' : '(Gates Open)'}</span>
        <span class="ss-badge ${regime === 'Risk-on' ? 'ss-badge-ok' : regime === 'Stress' ? 'ss-badge-unval' : 'ss-badge-warn'}">${regime}</span>
      </div>
      <div class="ss-regime-tile"><div>SPY vs 200d MA</div><strong>${spyDist >= 0 ? '+' : ''}${spyDist.toFixed(1)}%</strong></div>
      <div class="ss-regime-tile"><div>VIX Level</div><strong>${vix.toFixed(2)}</strong></div>
      <div class="ss-regime-tile"><div>VIX / VIX3M</div><strong>${ratio.toFixed(2)} ${ratio >= 1 ? '(Backwardation)' : '(Contango)'}</strong></div>
      <div class="ss-regime-tile"><div>30-Ticker Breadth (&gt;50d)</div><strong>${breadth.toFixed(0)}% (${above50}/${total})</strong></div>
    `;
    return { regime, spyAbove200: spyLast > spy200, vix, ratio, breadth };
  }

  // Wire SSUI.update(1..6, SS.prox.s1..s6(...), {series, levels})
  function wireSignals(prices, sym = 'SPY', regimeInfo) {
    if (!window.SSUI || !window.SS?.prox) return;
    const bars = prices.tickers?.[sym]?.bars || prices.tickers?.SPY?.bars || [];
    if (bars.length < 65) return;
    const closes = bars.map(b => b.c);
    const last60 = closes.slice(-60);
    const close = closes.at(-1);
    const ma200 = sma(closes, 200) || sma(closes, 60);
    const ma20 = sma(closes, 20);
    const std20 = Math.sqrt(closes.slice(-20).reduce((s, x) => s + (x - ma20) ** 2, 0) / 20);
    const bbLower = ma20 - 2 * std20;
    const bbUpper = ma20 + 2 * std20;
    const low63 = Math.min(...closes.slice(-64, -1));
    const r14 = rsi(closes, 14);
    const r2 = rsi(closes, 2);

    try { window.SSUI.update(1, window.SS.prox.s1(close, ma200, r14), { series: last60, levels: [{ label: 'MA200', v: ma200 }] }); } catch {}
    try { window.SSUI.update(2, window.SS.prox.s2(regimeInfo.vix, regimeInfo.ratio), { series: last60, levels: [{ label: 'VIX/VIX3M=1.0', v: close }] }); } catch {}
    try { window.SSUI.update(3, window.SS.prox.s3(close, low63), { series: last60, levels: [{ label: '5% below 63d low', v: low63 * 0.95 }] }); } catch {}
    try { window.SSUI.update(4, window.SS.prox.s4(r2, close, ma200), { series: last60, levels: [{ label: 'MA200', v: ma200 }] }); } catch {}
    try { window.SSUI.update(5, window.SS.prox.s5(close, bbLower, r14), { series: last60, levels: [{ label: 'BB Lower', v: bbLower }, { label: 'BB Upper', v: bbUpper }] }); } catch {}
    try { window.SSUI.update(6, window.SS.prox.s6(close, bars.at(-1).h, bars.at(-1).l), { series: last60, levels: [{ label: 'Prior High', v: bars.at(-2).h }] }); } catch {}
  }

  // Quality of Life: .ics sell-date export, Trade-Log JSON backup/restore, Theme toggle
  function exportSellDateICS(ticker, sellDateYYYYMMDD) {
    const dt = sellDateYYYYMMDD.replace(/-/g, '');
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//StockSignaler//EN',
      'BEGIN:VEVENT', `DTSTART;VALUE=DATE:${dt}`, `DTEND;VALUE=DATE:${dt}`,
      `SUMMARY:StockSignaler SELL ${ticker}`, 'DESCRIPTION:Scheduled exit from StockSignaler (no daily stop-loss).',
      'END:VEVENT', 'END:VCALENDAR'
    ].join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
    a.download = `sell-${ticker}-${dt}.ics`;
    a.click();
  }

  function renderQoLControls() {
    if (document.getElementById('ss-qol-bar')) return;
    const bar = document.createElement('div');
    bar.id = 'ss-qol-bar';
    bar.className = 'ss-qol-bar';
    bar.innerHTML = `
      <button class="ss-btn" id="ss-btn-ics">Export Sell Date (.ics)</button>
      <button class="ss-btn" id="ss-btn-export-log">Export Trade Log (JSON)</button>
      <label class="ss-btn" style="cursor:pointer;">Restore Trade Log <input type="file" id="ss-inp-restore" accept=".json" hidden></label>
      <button class="ss-btn" id="ss-btn-theme">Theme: System</button>
    `;
    (document.getElementById('ss-regime-host') || document.body).after(bar);

    document.getElementById('ss-btn-ics').onclick = () => {
      const sym = prompt('Ticker to schedule sell date for:', 'AAPL');
      const dt = prompt('Sell date (YYYY-MM-DD):', new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10));
      if (sym && dt) exportSellDateICS(sym.toUpperCase(), dt);
    };
    document.getElementById('ss-btn-export-log').onclick = () => {
      const dump = JSON.stringify(localStorage, null, 2);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([dump], { type: 'application/json' }));
      a.download = `stocksignaler-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      localStorage.setItem('ss_last_backup', String(Date.now()));
    };
    document.getElementById('ss-inp-restore').onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const obj = JSON.parse(await f.text());
      Object.entries(obj).forEach(([k, v]) => localStorage.setItem(k, v));
      alert('Trade log & settings restored. Reloading...');
      location.reload();
    };
    const themes = ['system', 'dark', 'light'];
    let idx = themes.indexOf(localStorage.getItem('ss_theme') || 'system');
    if (idx < 0) idx = 0;
    document.documentElement.dataset.theme = themes[idx];
    document.getElementById('ss-btn-theme').textContent = `Theme: ${themes[idx]}`;
    document.getElementById('ss-btn-theme').onclick = (e) => {
      idx = (idx + 1) % themes.length;
      document.documentElement.dataset.theme = themes[idx];
      localStorage.setItem('ss_theme', themes[idx]);
      e.target.textContent = `Theme: ${themes[idx]}`;
    };

    const lastB = Number(localStorage.getItem('ss_last_backup') || 0);
    if (Date.now() - lastB > BACKUP_REMINDER_DAYS * 86400000) {
      const note = document.createElement('span');
      note.className = 'ss-badge ss-badge-warn';
      note.textContent = 'Backup reminder: Export Trade Log';
      bar.appendChild(note);
    }
  }

  async function renderBacktestSection() {
    const host = document.createElement('section');
    host.id = 'ss-backtest-panel';
    host.className = 'ss-backtest-panel';
    try {
      const res = await fetch('./data/backtest.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('Run scripts/backtest_audit.py locally and commit data/backtest.json');
      const bt = await res.json();
      const s3 = bt.signals.s3;
      const s4 = bt.signals.s4_ma5_exit;
      host.innerHTML = `
        <h3>Backtest Audit (${bt.period}) <span class="ss-badge ss-badge-ok">Audited</span></h3>
        <p style="font-size:12px;opacity:.8">${bt.entryAssumption} | Round-trip cost: ${bt.costsBpsRoundTrip} bps</p>
        <p style="font-size:12px">Benchmarks — SPY B&H: <strong>${bt.benchmarks.SPY_buyHoldPct}%</strong> | QQQ B&H: <strong>${bt.benchmarks.QQQ_buyHoldPct}%</strong> | Random 5d: <strong>${bt.benchmarks.random5d_avgRetPct}%</strong> (${bt.benchmarks.random5d_winRate}% win)</p>
        <table class="ss-bt-table">
          <thead><tr><th>Signal</th><th>Status</th><th>n</th><th>Win % (95% CI)</th><th>Avg Win / Loss</th><th>Expectancy</th><th>PF</th><th>Max DD</th></tr></thead>
          <tbody>
            <tr><td>#3 (5% below 63d low)</td><td><span class="ss-badge ss-badge-ok">Backtested</span></td><td>${s3.n}</td><td>${s3.winRate}% (${s3.ci95[0]}–${s3.ci95[1]}%)</td><td>+${s3.avgWin}% / ${s3.avgLoss}%</td><td>${s3.expectancy}%</td><td>${s3.profitFactor}</td><td>${s3.maxDrawdown}%</td></tr>
            <tr><td>#4 (RSI2&lt;5, MA5 exit)</td><td><span class="ss-badge ss-badge-ok">Backtested</span></td><td>${s4.n}</td><td>${s4.winRate}% (${s4.ci95[0]}–${s4.ci95[1]}%)</td><td>+${s4.avgWin}% / ${s4.avgLoss}%</td><td>${s4.expectancy}%</td><td>${s4.profitFactor}</td><td>${s4.maxDrawdown}%</td></tr>
            <tr><td>#6 (ORB Intraday)</td><td><span class="ss-badge ss-badge-unval">Unvalidated</span></td><td colspan="6">${bt.signals.s6_orb.note}</td></tr>
          </tbody>
        </table>
        <p style="font-size:11px;opacity:.7;margin-top:8px">${bt.disclaimer}</p>
      `;
    } catch (e) {
      host.innerHTML = `<h3>Backtest Audit <span class="ss-badge ss-badge-unval">Pending data/backtest.json</span></h3>
        <p style="font-size:12px">Run <code>python scripts/backtest_audit.py</code> locally and commit <code>data/backtest.json</code> to populate audited 2021–2026 metrics. Backtests are not guarantees; not investment advice.</p>`;
    }
    (document.querySelector('main') || document.body).appendChild(host);
  }

  window.SSV2 = { s1RsiSizing, exportSellDateICS, WORKER_URL };

  window.addEventListener('DOMContentLoaded', async () => {
    try {
      const prices = await loadSameOriginPrices();
      renderFreshnessChip(prices);
      const regimeInfo = renderMarketRegime(prices);
      wireSignals(prices, 'SPY', regimeInfo);
    } catch (e) {
      renderFreshnessChip(null);
      console.warn('[SSV2]', e.message);
    }
    renderQoLControls();
    renderBacktestSection();
  });
})();
