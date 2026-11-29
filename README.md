
# Crypto Flow Radar

Crypto Flow Radar is a multi-app repository, not one single bot. It contains a Cloudflare-hosted crypto signal service and website, a separate meme-token analytics site, paper-trading bots, and a standalone Base USDC payment-monitoring prototype. These projects share a repository but have separate runtimes, data, and deployment paths.

> **Risk note:** Signals and paper-bot results are informational, not financial advice. The signal bot does not place exchange orders. Backtests are historical simulations and do not guarantee future results. The settlement service detects incoming payments; it does not send refunds or payouts.

## At a glance

| Component | Main location | Runtime / deployment | What it does |
|---|---|---|---|
| Signal bot and signal website | `bot/`, `smc-screener/`, root `wrangler.jsonc` | [Cloudflare Worker](https://crypto-flow-radar.live-scanner.workers.dev); static assets also publish to [GitHub Pages](https://spyder15.github.io/crypto-flow-radar/) | Scans markets, sends Telegram alerts, tracks simulated outcomes, serves dashboards and live records |
| Meme-token analytics | `meme-token/` | Separate [Cloudflare Worker/site](https://meme-trench.spyder-radar.workers.dev) and scheduled GitHub Actions | Displays market/on-chain flows and token activity; does not buy tokens |
| Bybit proxy | `meme-token/bybit-proxy/` | Separate [Worker](https://bybit-proxy.spyder-radar.workers.dev) | A proxy endpoint checked/deployed by its own workflow |
| Paper bot | `paper-bot/` | GitHub Actions and Node.js | Simulates trades with fake money; no exchange trading keys |
| USDC settlement prototype | `settlement/` | Standalone Node.js server, SQLite, Base RPC | Creates payment requests and verifies incoming Base USDC transfers |

For the detailed operator guide, see [`GUIDE.md`](GUIDE.md). Each component also has its own guide: [`bot/README.md`](bot/README.md), [`meme-token/README.md`](meme-token/README.md), [`paper-bot/README.md`](paper-bot/README.md), and [`settlement/README.md`](settlement/README.md).

## How the pieces connect

### Signal bot and website

```text
Cloudflare Cron
  -> bot/worker.js
  -> bot/data.js -> Bybit public API (and Hyperliquid for legacy markets)
  -> bot/signals.js + smc-screener/lib.js
  -> entry queue / trade state -> Cloudflare KV binding TRADES
  -> Telegram Bot API (messages and QuickChart images)

Browser
  -> Cloudflare Worker static assets OR GitHub Pages
  -> Binance/public market APIs for live dashboard data
  -> Worker /api/trades and /api/ideas -> TRADES KV for bot records
```

The scanner uses Bybit public market data. The browser dashboard has its own market-data requests, including Binance feeds; the website and bot do **not** share one exchange connection. They share signal-analysis code through `smc-screener/lib.js`, but their data paths and refresh timing differ.

### Meme-token analytics

```text
GitHub Actions snapshot job
  -> meme-token/whale-buys.js
  -> GeckoTerminal + GoPlus and configured chain/pool list
  -> site/data.json (generated) + whale-state.json (state)
  -> Wrangler deploy -> separate meme-trench Worker/site

Visitor's browser
  -> snapshot + periodic GeckoTerminal/DexScreener requests
  -> live page updates while the page is open
```

The MARKET FLOW view and pro panels also request public data from CoinGecko, DefiLlama, alternative.me, and Binance. ETF panels use configured provider endpoints; the ETH ETF integration requires `XOOMAR_KEY`. Some alert features are browser-side and only run while the page is open.

### Paper trading and payment monitoring

```text
paper-bot GitHub Action -> Bybit public market data -> local JSON paper state -> optional Telegram
meme-quant Action       -> meme-token quant bot -> fake-money state / protected push endpoint
settlement browser      -> Node HTTP API -> Base RPC (viem) -> SQLite request/transfer state
```

These are separate from the main signal Worker. The paper bots do not place orders. The settlement server checks real on-chain transfer logs but has no automatic outbound refund/payout implementation.

## Main signal service

### Signal scan and lifecycle

The main Worker is `bot/worker.js`, configured by root `wrangler.jsonc`. It uses the `TRADES` KV binding for signal deduplication, pending entries, open/closed trade state, health state, and radar records.

1. The 1H, 4H, and 1D scan crons run during minutes 1-5 after a candle close. Each minute is a batch; the configured batch size is 25 symbols, for up to 125 ranked symbols.
2. `bot/data.js` fetches Bybit tickers/candles/open interest and handles legacy Hyperliquid candles. The latest forming candle is excluded from signal analysis.
3. `bot/signals.js` uses `smc-screener/lib.js` for shared market analysis and evaluates setups plus confirmations.
4. Candidates enter the pending queue. `bot/entry-monitor.js` checks closed 1-minute candles and only activates a candidate after its entry is touched; stale, invalidated, or ambiguous candidates are cancelled.
5. Active paper-tracked signals are stored in KV. `bot/track.js` and `bot/spyder.js` check later price action, reply to the original Telegram alert on lifecycle events, and maintain statistics.
6. `bot/chart.js` creates chart images through QuickChart. `bot/worker.js` sends the message/photo through Telegram Bot API.
7. `smc-screener/live.js` reads the Worker’s `/api/trades` endpoint to display open and closed records.

Typical confirmation checks include trend/open-interest score, EMA stack, ADX, volume, funding, FVG, VWAP, and value-area reclaim. Exact timeframe strategies and filters are in `bot/worker.js` and `bot/signals.js`; do not infer performance from a displayed signal. The scanner posts ideas and tracks hypothetical outcomes; it never places exchange orders.

### Scheduled work (UTC)

The deployed cron list is in `wrangler.jsonc`; routing is in `bot/worker.js`.

| Cron | Current role |
|---|---|
| `1-5 * * * *` | 1H scan, split across five batches |
| `1-5 */4 * * *` | 4H scan |
| `1-5 0 * * *` | 1D scan |
| `* * * * *` | Pending-entry monitor and open-trade tracking; selected minutes also run radar, idea tracking, watchdog, and optional whale alerts |
| `30 18 * * *` | Daily summary; the weekly report is also sent on Sunday |

Whale alerts require `ENABLE_WHALE_ALERTS=1`. Some radar/idea jobs depend on `CRYPTO_EXTRAS` not being set to `"0"`. Check the deployed Worker variables before assuming optional jobs are enabled.

### Telegram and protected Worker routes

`POST /__tweet` accepts a protected JSON webhook, checks the configured X username, suppresses duplicate tweet IDs for seven days, and sends the tweet text plus original link to Telegram. It does not create the tweet or poll X itself; an external automation such as IFTTT must call it. X polling frequency and delays come from that automation's plan/settings, not Cloudflare.

Other protected routes are for manual operations/testing, including `/__run`, `/__track`, `/__weekly`, `/__ping`, `/__radar`, `/__whales`, `/__ideas`, and Spyder diagnostics. They require `RUN_KEY`. Avoid sharing the key or putting it in screenshots or source control. The `/api/trades` and `/api/ideas` endpoints serve website data and are not the same as the protected admin routes.

### Ticker outage fallback

The scanner and Signal Radar use the last successful Bybit ticker snapshot in KV key `market:tickers:v1` for up to one hour if the ticker-universe request fails. The cached snapshot contains ticker ranking/volume and funding data; candles and open-interest data continue to be fetched live. The fallback uses KV `get`/`put`, not KV `list`. It does not protect against extended outages or failures of the candle/open-interest endpoints.

### Main Worker files

| File | Responsibility |
|---|---|
| `wrangler.jsonc` | Main Worker name/entry point, `TRADES` namespace, static asset directory, cron schedule, and non-secret variables |
| `wrangler.markets.jsonc` | Alternate markets/Spyder configuration. It points at a **different KV namespace** and has different symbols/options; do not deploy it unless that separate environment is intended |
| `bot/worker.js` | Worker entry point, cron routing, Telegram formatting/sending, webhook and HTTP routes, main scanner |
| `bot/data.js` | Bybit/Hyperliquid public market-data adapters and ticker-cache fallback |
| `bot/signals.js` | Setup detection, confirmations, risk/target levels; calls shared `smc-screener/lib.js` analysis |
| `bot/entry-monitor.js` | Pending entry queue and 1-minute entry validation |
| `bot/open-index.js` | KV index helpers for open/pending trade keys; can list as a recovery fallback if an index is missing/invalid |
| `bot/track.js` | Main trade outcome tracking, health/watchdog and summaries |
| `bot/spyder.js`, `bot/spyder-strategy.js` | Experimental/paper-tracked Spyder strategy and tracking |
| `bot/radar.js`, `bot/ideas.js` | Funding/volume radar and tracked hypothetical ideas |
| `bot/whalewatch.js`, `bot/whales-list.mjs` | Hyperliquid wallet alerts and wallet-list refresh |
| `bot/chart.js` | Chart generation request and image formatting |
| `bot/backtest.mjs`, `bot/backtest-spyder.mjs` | Historical strategy experiments; not live execution |
| `bot/*.test.js` | Unit tests for market-data adapters, entry monitoring, KV index and tracking behavior |

### Main Worker settings and secrets

Configure secrets with Wrangler or in the Cloudflare dashboard; never commit their values.

| Name | Type | Purpose |
|---|---|---|
| `TG_TOKEN` | Secret | Telegram bot token |
| `TG_CHAT` | Secret | Telegram destination chat/channel |
| `RUN_KEY` | Secret | Protects manual/admin routes and tweet webhook |
| `TF`, `BATCH`, `SYMBOLS`, `MIN_CONF`, `RISK_USD`, `MAX_DAY`, `INCLUDE` | Wrangler vars | Timeframe, scan batch, optional fixed symbol list, confidence threshold, message risk estimate, daily cap, extra symbols |
| `CRYPTO_EXTRAS`, `ENABLE_WHALE_ALERTS`, `ONLY_SPYDER` | Optional vars | Enable/disable optional jobs or select the alternate Spyder-only behavior |

The main Worker does not need exchange trading credentials. Bybit and Hyperliquid data used by it is public market data.

## `smc-screener/` website

The same static site is served as assets by the main Cloudflare Worker (`wrangler.jsonc`) and published from `smc-screener/` to GitHub Pages by `.github/workflows/pages.yml`. Browser-side features make their own external requests; a static GitHub Pages deployment does not run the Cloudflare Worker APIs.

| File | Responsibility |
|---|---|
| `smc-screener/index.html`, `landing.js`, `landing.css`, `theme.js` | Landing page and its live summary/tape |
| `smc-screener/dashboard.html`, `app.js`, `style.css` | Interactive scanner/dashboard; market data is fetched by the browser |
| `smc-screener/lib.js` | Shared indicators, market analysis, signal logic used by both dashboard and bot |
| `smc-screener/live.html`, `live.js`, `live.css`, `home-live.js` | Live trade ledger/statistics; uses Worker `/api/trades` when hosted with the Worker |
| `smc-screener/radar.html`, `radar.js`, `radar.css` | Browser radar, event feed, ideas, wallets and market summaries |
| `smc-screener/whales.json` | Wallet list consumed by site/radar jobs |
| `smc-screener/preview.json` | Static preview/backtest data; not live trades |
| `smc-screener/_headers` | Static response/security/cache headers |
| `smc-screener/og.png`, `og-live.png` | Social preview images |

Website data sources include Binance public REST/WebSocket feeds, Hyperliquid public APIs, CoinGecko, and DefiLlama, depending on the page/panel. Browser-only live panels may stop updating when the page is closed or a provider rate-limits the browser. The landing page can describe a wider Binance scanner than the Telegram Worker, whose live market feed is Bybit; treat them as separate data paths.

## `meme-token/` analytics app

This is a distinct app and Worker (`meme-trench`), not the `crypto-flow-radar` signal Worker. Its site is a market/on-chain activity viewer; it does not buy or sell tokens. MARKET FLOW shows broad market/sector data, top coins, and exchange activity. MEME TRENCH shows chain/token flows, pool activity, safety labels, and whale-buy feeds.

### Data flow and integrations

* The MARKET FLOW view uses public CoinGecko, DefiLlama, alternative.me and Binance feeds (including browser WebSockets).
* The MEME TRENCH snapshot job uses GeckoTerminal pool/trade data and GoPlus token safety checks. The browser also polls GeckoTerminal and DexScreener while the page is open.
* Hyperliquid public data powers wallet/position-related panels.
* ETF panels use `btcetfdata.com` and `xoomar.com`; the ETH ETF request requires `XOOMAR_KEY`.
* Optional browser alerts may use user-configured browser storage/Telegram; they are client-side features, not the main signal bot’s Telegram pipeline.
* Some live data is rate-limited and delayed. A browser tab must stay open for browser polling; free public endpoints do not guarantee real-time delivery.

### Important files

| File | Responsibility |
|---|---|
| `meme-token/wrangler.jsonc` | Separate Worker/assets config for the meme-token site |
| `meme-token/worker.js` | Site/API Worker routes and static asset handling |
| `meme-token/site/index.html` | Main analytics UI |
| `meme-token/whale-buys.js` | GitHub Actions snapshot generator |
| `meme-token/whale-config.json` | Networks, pools, and collection thresholds |
| `meme-token/lib.js` | Shared HTTP and token-safety helpers |
| `meme-token/whale-state.json` | Generated/persisted snapshot state |
| `meme-token/wallets.json` | Optional wallet labels |
| `meme-token/scan.js` | Separate manual scanner; supports a dry-run mode |
| `meme-token/quant-bot.js`, `meme-quant-bot.js`, `quant-backtest.mjs` | Quant/paper-trading and research tools; check each config before running |
| `meme-token/bybit-proxy/worker.js`, `meme-token/bybit-proxy/wrangler.jsonc` | Separate Bybit proxy Worker |

The Bybit proxy has its own deployment workflow. Do not assume it is the market-data route for every other app; check the caller in the relevant code.

## `paper-bot/`

The standalone paper bot uses Bybit public data and local JSON state. It has a fake-money account and risk/drawdown limits; it does not contain exchange order execution or require exchange API keys. Optional Telegram alerts use GitHub Actions secrets. See [`paper-bot/README.md`](paper-bot/README.md) and `paper-bot/config.json` before running or resetting state.

| File | Responsibility |
|---|---|
| `paper-bot/src/bot.js` | Paper-bot cycle, market scan and simulated state transitions |
| `paper-bot/src/data.js` | Bybit public market data |
| `paper-bot/src/signals.js`, `src/lib.cjs` | Strategy and shared calculations |
| `paper-bot/config.json` | Fake account/risk/strategy settings |
| `paper-bot/state.json` | Persistent paper account/trade state |
| `paper-bot/package.json` | Local scripts and dependencies |
| `.github/workflows/paper-bot.yml` | Scheduled paper-bot runs |

## `settlement/` Base USDC prototype

This standalone Node.js app creates merchant payment requests and checks Base-chain transaction receipts. A request defaults to a 15-minute expiry; incoming transfers are checked against the configured merchant, USDC contract, requested amount, expiry, and five confirmations. `settlement/server.js` serves the UI/API, `settlement/chain.js` reads blocks and ERC-20 transfer logs through `viem`, `settlement/core.js` evaluates the rules, and `settlement/db.js` persists requests and replay-protection records in SQLite.

The current code handles incoming Base USDC transfer detection and request status only. It can mark overpayments/refunds-due in state, but it does not submit outgoing refunds or other payouts. It is not connected to the main Worker’s KV ledger or signal bot.

Key settings: `BASE_RPC_URL` selects the Base RPC endpoint and `DB_PATH` selects the SQLite file. The USDC contract and six-decimal precision are defined in `settlement/core.js`. See `settlement/README.md` for run instructions and API details. Tests are in `settlement/core.test.js`.

## GitHub Actions and deployment paths

| Workflow | Trigger | Effect |
|---|---|---|
| `.github/workflows/pages.yml` | Pushes affecting `smc-screener/**` or manual dispatch | Publishes `smc-screener/` to GitHub Pages |
| `.github/workflows/whales.yml` | Daily at 03:00 UTC or manual dispatch | Refreshes `smc-screener/whales.json`; commits if changed |
| `.github/workflows/meme-token.yml` | Every 30 minutes, relevant pushes, or manual dispatch | Refreshes meme snapshot, deploys the separate meme Worker, saves state |
| `.github/workflows/meme-quant.yml` | Every 5 minutes or manual dispatch | Runs the meme quant paper bot |
| `.github/workflows/paper-bot.yml` | Scheduled (see workflow) or manual dispatch | Runs the standalone paper bot |
| `.github/workflows/push-check.yml` | Every 5 minutes or manual dispatch | Calls the protected meme-trench push endpoint |
| `.github/workflows/bybit-check.yml` | Relevant proxy changes or manual dispatch | Deploys and smoke-tests the separate Bybit proxy |

The main signal Worker is deployed separately with `npx wrangler deploy` from the repository root, which uses root `wrangler.jsonc`. The meme Worker uses its own config and workflow. Review the intended account, Worker name, KV namespace, and environment before any deploy. In particular, root `wrangler.markets.jsonc` points at a different KV namespace than `wrangler.jsonc`.

GitHub Actions secret **names** referenced by workflows/code include `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_SECRET_TOKEN`, `PUSH_RUN_KEY`, and optional Telegram/provider secrets such as `TG_TOKEN`, `TG_CHAT`, and `XOOMAR_KEY`. Configure values only in GitHub/Cloudflare secret stores; never put them in README, committed JSON, shell history, or screenshots.

## Third-party services and purpose

| Service | Used by | Purpose |
|---|---|---|
| Cloudflare Workers / KV | Main bot, meme site, Bybit proxy | Cron execution, HTTP APIs, static assets and persistent app state |
| GitHub Actions / GitHub Pages | All scheduled workflows and screener site | Scheduled jobs, deployments and static hosting |
| Bybit public API | Main signal bot, paper bot, proxy tools | Tickers, candles, funding and open-interest market data |
| Binance public REST/WebSockets | Screener and meme-token MARKET FLOW | Browser market prices, derivatives, liquidations and charts |
| Hyperliquid public API | Main bot legacy markets, wallet tools, screener/meme features | Candles, positions, fills and public wallet data |
| Telegram Bot API | Main signal bot and optional paper/browser alerts | Bot notifications; not used for exchange execution |
| QuickChart | Main signal bot | Renders chart images from selected market data |
| CoinGecko / DefiLlama / alternative.me | Meme-token MARKET FLOW | Market cap, sector/chain, and sentiment data |
| GeckoTerminal / DexScreener / GoPlus | Meme-token analytics | Pool/trade snapshots, live pair data, token safety checks |
| btcetfdata.com / xoomar.com | Meme-token ETF panels | ETF-related data feeds |
| X / IFTTT (or another webhook automation) | Tweet-to-Telegram path | Automation watches X and POSTs tweet text/ID/link to the protected Worker webhook |
| Base RPC via `viem` | Settlement prototype | Reads Base blocks, transaction receipts and USDC transfer logs |
| SQLite (`node:sqlite`) | Settlement prototype | Local requests and used-transfer tracking |

Provider availability, quotas and response policies can change. A successful deployment or historical test is not a guarantee of uninterrupted data or message delivery.

## Configuration and safe operation

* Keep credentials in Wrangler secrets or GitHub Actions secrets. This README intentionally lists names only.
* Check the target configuration before deploying. `wrangler.jsonc`, `wrangler.markets.jsonc`, `meme-token/wrangler.jsonc`, and `meme-token/bybit-proxy/wrangler.jsonc` target different apps/resources.
* KV list operations are not used by the ticker cache. The open-key helper may use KV `list()` only as a recovery path when an index is missing or invalid; avoid repeatedly deleting/corrupting its index keys.
* Do not interpret ticker/market data or paper results as guaranteed profit. No bot in this repository guarantees profitability.
* The main signal bot, paper bot, and meme-token trackers are not substitutes for financial review. Verify source data and risk settings before relying on alerts.

## Local checks

From the repository root:

```bash
# Signal-bot unit tests
node --test bot/*.test.js

# Settlement rule tests
(cd settlement && node --test)

# Build/package-check the main Worker without uploading it
npx wrangler deploy --dry-run
```

See `GUIDE.md` for the longer operator walkthrough and component-specific READMEs for local setup, API details, and component-specific commands.
