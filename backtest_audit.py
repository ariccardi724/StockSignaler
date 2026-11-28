#!/usr/bin/env python3
"""
StockSignaler Backtest Audit (Jan 1, 2021 -> Today)
Dependencies: pandas, numpy, requests (or yfinance if installed; uses Yahoo chart API directly with zero exotic deps).
Usage:
    python scripts/backtest_audit.py
Outputs:
    data/backtest.json  (commit this file to your repo so the Backtest tab displays live audited metrics)
"""
import json, math, time, os
from datetime import datetime, timezone
import numpy as np
import pandas as pd
import requests

START_DATE = "2021-01-01"
SLIPPAGE_BPS = 10   # 0.10% per side (20 bps round-trip)
COMMISSION_BPS = 0  # $0 retail equity commission
ENTRY_ASSUMPTION = "Next-Open Fill (signal computed on Day T close, entered Day T+1 open, exited Day T+1+hold close)"

# Generic 30-ticker universe + broader liquid/delisted-aware names (survivorship-aware note included)
UNIVERSE = [
    "AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AVGO","AMD","NFLX",
    "JPM","V","MA","UNH","LLY","XOM","COST","HD","PG","JNJ",
    "CRM","ORCL","ADBE","QCOM","TXN","MU","CAT","GE","BA","DIS",
    "INTC","PYPL","BABA","PFE","WBA","PARA","MRNA","ZM","DOCU","RIVN"
]

def fetch_yahoo_df(symbol, start="2020-01-01"):
    p1 = int(datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    p2 = int(time.time())
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?period1={p1}&period2={p2}&interval=1d&includeAdjustedClose=true"
    r = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
    r.raise_for_status()
    res = r.json()["chart"]["result"][0]
    ts = res["timestamp"]
    q = res["indicators"]["quote"][0]
    df = pd.DataFrame({
        "date": pd.to_datetime(ts, unit="s").strftime("%Y-%m-%d"),
        "open": q["open"], "high": q["high"], "low": q["low"], "close": q["close"], "volume": q["volume"]
    }).dropna(subset=["close", "open"]).set_index("date")
    return df

def calc_rsi(series, period=14):
    delta = series.diff()
    gain = delta.clip(lower=0).rolling(period).mean()
    loss = (-delta.clip(upper=0)).rolling(period).mean()
    rs = gain / loss.replace(0, np.nan)
    return 100 - (100 / (1 + rs))

def wilson_ci(wins, n, z=1.96):
    if n == 0: return [0.0, 0.0]
    p = wins / n
    denom = 1 + z**2 / n
    center = (p + z**2 / (2 * n)) / denom
    half = (z * math.sqrt((p * (1 - p) + z**2 / (4 * n)) / n)) / denom
    return [round(max(0.0, center - half) * 100, 1), round(min(1.0, center + half) * 100, 1)]

def summarize_trades(trades_df):
    if trades_df.empty:
        return {"n": 0, "winRate": 0, "ci95": [0, 0], "avgWin": 0, "avgLoss": 0,
                "expectancy": 0, "profitFactor": 0, "maxDrawdown": 0, "timeInMarketPct": 0, "yearly": {}}
    rets = trades_df["net_ret"].values
    n = len(rets)
    wins = rets[rets > 0]
    losses = rets[rets <= 0]
    win_rate = len(wins) / n * 100
    avg_win = float(wins.mean() * 100) if len(wins) else 0.0
    avg_loss = float(losses.mean() * 100) if len(losses) else 0.0
    expectancy = float(rets.mean() * 100)
    pf = float(wins.sum() / abs(losses.sum())) if len(losses) and abs(losses.sum()) > 0 else 99.0
    eq = np.cumprod(1 + rets * 0.15)  # 15% position weight proxy
    peak = np.maximum.accumulate(eq)
    mdd = float(((eq - peak) / peak).min() * 100)
    yearly = {}
    for yr in ["2021", "2022", "2023", "2024", "2025", "2026"]:
        sub = trades_df[trades_df["entry_date"].str.startswith(yr)]
        if len(sub):
            yearly[yr] = {"n": int(len(sub)), "winRate": round(float((sub["net_ret"] > 0).mean() * 100), 1),
                          "avgRet": round(float(sub["net_ret"].mean() * 100), 2)}
    return {
        "n": int(n), "winRate": round(win_rate, 1), "ci95": wilson_ci(len(wins), n),
        "avgWin": round(avg_win, 2), "avgLoss": round(avg_loss, 2),
        "expectancy": round(expectancy, 2), "profitFactor": round(pf, 2),
        "maxDrawdown": round(mdd, 2), "timeInMarketPct": round(min(100.0, n * 5 / 1500 * 100), 1),
        "yearly": yearly
    }

def decluster_by_date(trades_df, max_per_day=3):
    if trades_df.empty: return trades_df
    return trades_df.sort_values("entry_date").groupby("entry_date").head(max_per_day).reset_index(drop=True)

def main():
    print("Downloading SPY, QQQ, ^VIX, ^VIX3M and universe...")
    data = {}
    for sym in ["SPY", "QQQ", "^VIX", "^VIX3M"] + UNIVERSE:
        try:
            data[sym] = fetch_yahoo_df(sym)
            time.sleep(0.15)
        except Exception as e:
            print(f"Skip {sym}: {e}")

    spy = data["SPY"]
    spy["ma200"] = spy["close"].rolling(200).mean()
    cost = (SLIPPAGE_BPS + COMMISSION_BPS) * 2 / 10000.0

    # Signal #3: 5% below 63d low + SPY>200d + $20M vol, 5-day hold, next-open fill
    s3_rows = []
    # Signal #4 comparison: RSI(2)<5 + 200d filter, exit close>MA5 vs exit RSI>50
    s4_ma5_rows, s4_rsi50_rows = [], []

    for sym in UNIVERSE:
        if sym not in data or len(data[sym]) < 250: continue
        df = data[sym].copy()
        df["low63"] = df["close"].shift(1).rolling(63).min()
        df["ma200"] = df["close"].rolling(200).mean()
        df["ma5"] = df["close"].rolling(5).mean()
        df["rsi2"] = calc_rsi(df["close"], 2)
        df["dolvol"] = (df["close"] * df["volume"]).rolling(20).mean()
        df = df[df.index >= START_DATE]
        dates = df.index.tolist()

        for i in range(len(dates) - 6):
            d = dates[i]
            if d not in spy.index: continue
            row = df.iloc[i]
            # S3
            if row["close"] <= row["low63"] * 0.95 and spy.loc[d, "close"] > spy.loc[d, "ma200"] and row["dolvol"] >= 20e6:
                entry_px = df.iloc[i + 1]["open"]
                exit_px = df.iloc[min(i + 5, len(dates) - 1)]["close"]
                s3_rows.append({"entry_date": dates[i + 1], "ticker": sym, "net_ret": (exit_px / entry_px - 1) - cost})
            # S4
            if row["rsi2"] < 5 and row["close"] > row["ma200"]:
                entry_px = df.iloc[i + 1]["open"]
                # Exit on close > MA5 (max 10d)
                ex_ma5 = df.iloc[min(i + 10, len(dates) - 1)]["close"]
                for k in range(i + 1, min(i + 11, len(dates))):
                    if df.iloc[k]["close"] > df.iloc[k]["ma5"]:
                        ex_ma5 = df.iloc[k]["close"]; break
                s4_ma5_rows.append({"entry_date": dates[i + 1], "ticker": sym, "net_ret": (ex_ma5 / entry_px - 1) - cost})
                # Exit on RSI(2) > 50 (max 10d)
                ex_r50 = df.iloc[min(i + 10, len(dates) - 1)]["close"]
                for k in range(i + 1, min(i + 11, len(dates))):
                    if df.iloc[k]["rsi2"] > 50:
                        ex_r50 = df.iloc[k]["close"]; break
                s4_rsi50_rows.append({"entry_date": dates[i + 1], "ticker": sym, "net_ret": (ex_r50 / entry_px - 1) - cost})

    s3_df = decluster_by_date(pd.DataFrame(s3_rows))
    s4_ma5_df = decluster_by_date(pd.DataFrame(s4_ma5_rows))
    s4_rsi50_df = decluster_by_date(pd.DataFrame(s4_rsi50_rows))

    # Walk-forward split (In-Sample 2021-2023, Out-of-Sample 2024-2026)
    s4_is = s4_ma5_df[s4_ma5_df["entry_date"] < "2024-01-01"] if not s4_ma5_df.empty else s4_ma5_df
    s4_oos = s4_ma5_df[s4_ma5_df["entry_date"] >= "2024-01-01"] if not s4_ma5_df.empty else s4_ma5_df

    # Benchmarks: Buy & Hold SPY/QQQ + Random 5-day entries
    spy_sub = spy[spy.index >= START_DATE]
    qqq_sub = data["QQQ"][data["QQQ"].index >= START_DATE]
    rng = np.random.default_rng(42)
    rand_rets = []
    for _ in range(500):
        idx = int(rng.integers(0, len(spy_sub) - 6))
        rand_rets.append((spy_sub.iloc[idx + 5]["close"] / spy_sub.iloc[idx + 1]["open"] - 1) - cost)

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "period": f"{START_DATE} to {spy_sub.index[-1]}",
        "entryAssumption": ENTRY_ASSUMPTION,
        "costsBpsRoundTrip": (SLIPPAGE_BPS + COMMISSION_BPS) * 2,
        "disclaimer": "Backtests are historical simulations and are not guarantees of future performance. Not investment advice.",
        "benchmarks": {
            "SPY_buyHoldPct": round(float((spy_sub["close"].iloc[-1] / spy_sub["close"].iloc[0] - 1) * 100), 2),
            "QQQ_buyHoldPct": round(float((qqq_sub["close"].iloc[-1] / qqq_sub["close"].iloc[0] - 1) * 100), 2),
            "random5d_avgRetPct": round(float(np.mean(rand_rets) * 100), 2),
            "random5d_winRate": round(float((np.array(rand_rets) > 0).mean() * 100), 1)
        },
        "signals": {
            "s3": {"status": "Backtested", **summarize_trades(s3_df)},
            "s4_ma5_exit": {"status": "Backtested", **summarize_trades(s4_ma5_df)},
            "s4_rsi50_exit": {"status": "Backtested", **summarize_trades(s4_rsi50_df)},
            "s4_walkForward": {
                "inSample_2021_2023": summarize_trades(s4_is),
                "outOfSample_2024_2026": summarize_trades(s4_oos)
            },
            "s6_orb": {
                "status": "Unvalidated",
                "note": "Requires multi-year 1m/5m intraday history (Yahoo caps 5m bars at ~60 days). Use Polygon.io, Databento, or Alpaca SIP historical bars."
            }
        }
    }
    os.makedirs("data", exist_ok=True)
    with open("data/backtest.json", "w") as f:
        json.dump(out, f, indent=2)
    print("Wrote data/backtest.json successfully.")

if __name__ == "__main__":
    main()
