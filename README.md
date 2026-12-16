# DipHunter autopilot (paper trading)

A 1:1 dip-buyer that runs by itself on GitHub every 30 minutes. No server, no API keys, no browser needed.
It scans Binance public data on 1-hour candles, runs the paper account, and saves everything in this repo (`docs/data/`).
A web page (GitHub Pages) shows the results. Paper trading only: it never places real orders.

**The strategy** (backtested 2021-2026 on BTC/ETH/SOL/XRP/BNB with costs, validated trade-by-trade):

- **Long:** when RSI(2) closes below 20 while price is still above its 200-hour average (panic dip inside an
  uptrend), place a limit buy 2.0 ATR *below* that close. You only get filled if the panic continues deeper.
- **Short:** exact mirror (RSI(2) above 80 while below the average, limit sell 2.0 ATR above).
- **Exits:** once filled, target and stop are both 1.0 ATR from the fill price — a strict 1:1 reward:risk.
- The limit order expires after 96 hours if never filled (about 25% of orders; no trade, no cost).

Backtest on the 5 majors: about 70% wins at 1:1, ~2 fills per day, profit factor ~1.6-2.1, worst streak
9 losses, worst drawdown ~15R, profitable every year 2021-2026.

**Stress test on the whole futures universe (2024-2026):** 896 of 930 coins ever listed on Binance
USDT-M futures (delisted ones included), 207,256 trades with the same rules — **69.1% wins at 1:1**,
+0.33R average, profit factor 2.0. The edge held in every liquidity bucket (even coins under
$10M/day), every year, and on both longs and shorts. 96% of coins ended profitable. The few losers
were tokenized-stock perps — which this scanner cannot scan anyway (it needs the coin's spot pair).
**Treat all of it as an upper bound** — the rules were found by searching many combinations on that
same history, and live fills are never guaranteed.

## The paper account starts when YOU go live

There are no backfilled trades. The account clock starts the moment the first scan runs in YOUR repo
(and you can restart it anytime by deleting the `startMs` line in `config.json`). Before the first
run, the page may show a placeholder snapshot with $10,000 and zero trades — that is normal.

## Which coins does it scan?

By default it picks them itself, on every scan: the most-traded Binance spot USDT pairs (minimum
$10M/day) that ALSO have a USD-M perpetual — the top 150 by volume, plus any coin that already
paper-traded (so the account stays continuous). Prices come from Binance's public spot endpoint
(perps track spot within a few basis points; that endpoint works from GitHub's US servers where the
futures API is blocked). Set `"symbols": ["BTCUSDT", ...]` in `config.json` to pin a fixed list, or
tune `universe.minVol` / `universe.maxScan`.

## Set up (about 10 minutes, once)

1. On github.com click **New repository**. Name it `diphunter` (or anything), choose **Public**, click Create.
   (Public repos get free unlimited Actions minutes; a private repo would burn its 2000 free minutes in ~2 weeks.)
2. Click **uploading an existing file** and drag in everything from this folder
   (`.github`, `docs`, `scanner`, `config.json`, `README.md`), then **Commit changes**.
   - If the hidden `.github` folder does not upload: click **Add file > Create new file**, type
     `.github/workflows/scan.yml` as the name and paste the content of that file from this folder.
3. **Settings > Pages**: Source = *Deploy from a branch*, Branch = `main`, folder = `/docs`, Save.
   Your page address appears there after a minute or two.
4. **Actions** tab: if GitHub asks, click *I understand my workflows, enable them*. Open **DipHunter scan**
   and click **Run workflow**. The first run starts the paper account (it replays the last 14 days) and takes 1-3 minutes.
5. Open your Pages address. Bookmark it. That is all: it updates by itself.

## Settings

Edit `config.json` on GitHub (pencil icon) and the next scan recomputes the whole paper account:

| Key | Meaning | Default |
|---|---|---|
| `universe.minVol` | min 24h spot volume (USD) for a coin to be scanned | `10000000` ($10M) |
| `universe.maxScan` | scan at most this many coins (most-traded first) | `150` |
| `risk` | risk per trade as a fraction of equity | `0.005` (0.5%) |
| `startEquity` | paper starting balance | `10000` |
| `cost` | round-trip cost of notional (fees + slippage) | `0.0007` (0.07%) |
| `fundingPct8h` | funding drag per 8h held | `0.0001` (0.01%) |
| `symbols` | fixed coin list; omit or `null` for the automatic universe | automatic |

To restart the account from today, delete the `startMs` line. To change the strategy itself, edit the
`strat` block (documented in `scanner/core.js`): `rsiTh`, `offAtr`, `distAtr`, `validH`.

## Optional phone alerts (Telegram)

Create a bot with @BotFather, send it a message, find your chat id, then in the repo
**Settings > Secrets and variables > Actions** add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
New paper signals (order placements and fills) are then sent to your phone.

## Things to know

- GitHub pauses scheduled jobs after 60 days with no human activity in the repo. If the page says the
  data is old, open the Actions tab and re-enable the workflow.
- The scanner uses Binance's public spot data endpoint (`data-api.binance.vision`) - it works from GitHub's
  US servers and needs no API key. Spot and perpetual prices track each other within a few basis points on
  these majors. Funding is applied as a flat configurable cost.
- The paper account is rebuilt from candle history on every scan, so it is fully deterministic: the same
  candles always produce the same trades. Fills happen at the limit price on closed candles; when a candle
  touches both the stop and the target, the stop is counted first (conservative).
- Results are committed only when something changes or every 3 hours, so the repo history stays small.
  `docs/data/signal_log.csv` and `closed_trades.csv` are your database.
- Judge the account after 3 months and 100+ closed trades, not before. Backtests are not a promise of
  future results; this is not financial advice.
