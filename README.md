
# Crypto Flow Radar

Crypto Flow Radar is a multi-app repository, not one single bot. It contains a Cloudflare-hosted crypto signal service and website, a separate meme-token analytics site, paper-trading bots, and a standalone Base USDC payment-monitoring prototype. These projects share a repository but have separate runtimes, data, and deployment paths.

> **Risk note:** Signals and paper-bot results are informational, not financial advice. The signal Worker can place optional orders only on Bybit Demo Trading; it has no mainnet order endpoint. Backtests are historical simulations and do not guarantee future results. The settlement service detects incoming payments; it does not send refunds or payouts.

## At a glance

| Component | Main location | Runtime / deployment | What it does |
|---|---|---|---|
| Signal bot and signal website | `bot/`, `smc-screener/`, root `wrangler.jsonc` | [Cloudflare Worker](https://crypto-flow-radar.live-scanner.workers.dev); static assets also publish to [GitHub Pages](https://spyder15.github.io/crypto-flow-radar/) | Scans markets, sends Telegram alerts, tracks simulated outcomes, serves dashboards and live records |
| Meme-token analytics | `meme-token/` | Separate [Cloudflare Worker/site](https://meme-trench.spyder-radar.workers.dev) and scheduled GitHub Actions | Displays market/on-chain flows and token activity; does not buy tokens |
| Bybit proxy | `meme-token/bybit-proxy/` | Separate [Worker](https://bybit-proxy.spyder-radar.workers.dev) | A proxy endpoint checked/deployed by its own workflow |
| Paper bot | `paper-bot/` | GitHub Actions and Node.js | Simulates trades with fake money; no exchange trading keys |
| USDC settlement prototype | `settlement/` | Standalone Node.js server, SQLite, Base RPC | Creates payment requests and verifies incoming Base USDC transfers |

For the detailed operator guide, see [`GUIDE.md`](GUIDE.md). Additional component guides are [`bot/README.md`](bot/README.md) and [`paper-bot/README.md`](paper-bot/README.md). Some older statements in those guides are historical; check code and current configuration when they disagree.

## How the pieces connect

### Signal bot and website

```text
Cloudflare Cron
  -> bot/worker.js
  -> bot/data.js -> Bybit proxy / Bybit public API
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
2. `bot/data.js` fetches Bybit tickers/candles/open interest. Ticker and candle requests use the project's Bybit proxy first, then direct Bybit hosts; open interest uses direct hosts. The latest forming candle is excluded from signal analysis.
3. `bot/signals.js` uses `smc-screener/lib.js` for shared market analysis and evaluates setups plus confirmations.
4. Candidates enter the pending queue and are posted as “Wait for entry” alerts. `bot/entry-monitor.js` checks closed 1-minute candles and only activates a candidate after its entry is touched; stale, invalidated, or ambiguous candidates are cancelled.
5. Active paper-tracked signals are stored in KV. `bot/track.js` and `bot/spyder.js` check later price action, reply to the original Telegram alert on lifecycle events, and maintain statistics.
6. `bot/chart.js` creates chart images through QuickChart. `bot/worker.js` sends the message/photo through Telegram Bot API.
7. `smc-screener/live.js` reads the Worker’s `/api/trades` endpoint to display open and closed records.

Typical confirmation checks include trend/open-interest score, EMA stack, ADX, volume, funding, FVG, VWAP, and value-area reclaim. Exact timeframe strategies and filters are in `bot/worker.js` and `bot/signals.js`; do not infer performance from a displayed signal. The scanner tracks candle-based outcomes; when enabled and configured, its separate Bybit Demo adapter may place a demo order after a confirmed entry.

Main signals use FVG setups, with EMA retests and Fibonacci pullbacks also enabled on 4H. The default configuration requires 6 of 8 confirmations and caps activated main entries at 12 per UTC day. Candidate alerts are posted while waiting; only a fresh, safe 1-minute entry touch activates candle-based tracking and any configured Bybit Demo order attempt. Duplicate setups and symbols with an already-open main trade are filtered; `RISK_USD` controls the demo order's maximum risk as well as the estimated size line.

#### Tracking and reliability

* Main-trade TP1 moves the tracked stop to entry; TP2 moves it to TP1; TP3 closes the tracked trade. If the same candle reaches both stop and target, the stop is counted first. These are candle-based estimates, not actual fills.
* Main trade outcomes include SL, break-even, stop at TP1, TP3 and expiry. Closed results are kept in KV; daily/weekly summaries and `/api/trades` use the live-trade filter in `bot/track.js`.
* Telegram trade signals and tracking are limited to Bybit-style USDT markets. Existing Hyperliquid open records are left in KV but no longer monitored or alerted; their stored TTLs still apply. Any real positions must be monitored separately.
* Tracking replays verified closed one-minute candles from the saved cursor. Missing history stops progress at the gap; recovered alerts over five minutes old are marked as delayed. Previously closed trades and gaps already passed by an old cursor are not automatically repaired.
* Telegram 429 responses are retried once; a failed photo can fall back to text. Failed tracking notifications can be stored in a trade's `pending` field and retried text-only. `health:track` and `health:track:ok` support the watchdog. These retries are best-effort, not guaranteed delivery.
* The experimental Spyder strategy is separate from the main setup: it uses 1H candle-body/sweep conditions and a fixed 1R target. It is paper-tracked, and its historical results do not prove profitability. `wrangler.markets.jsonc` selects a separate Spyder-only configuration; verify its account, namespace and Telegram destination before deploying it.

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

Within the minute cron, the watchdog runs at minute `7,22,37,52`, idea tracking at `10,25,40,55`, and radar at minute `5` of each hour. Optional whale checks run on eligible five-minute intervals. Free-plan request and KV quotas constrain how much each invocation can process.

### Telegram and protected Worker routes

`POST /__tweet` accepts a protected JSON webhook, checks the configured X username, suppresses duplicate tweet IDs for seven days, and sends the tweet text plus original link to Telegram. It does not create the tweet or poll X itself; an external automation such as IFTTT must call it. X polling frequency and delays come from that automation's plan/settings, not Cloudflare.

Other protected routes are for manual operations/testing, including `/__run`, `/__track`, `/__weekly`, `/__ping`, `/__radar`, `/__whales`, `/__ideas`, and Spyder diagnostics. They require `RUN_KEY`. Avoid sharing the key or putting it in screenshots or source control. The `/api/trades` and `/api/ideas` endpoints serve website data and are not the same as the protected admin routes.

`/__run` accepts `tf`, `batch` and `min` parameters; `test=1` sends up to two untracked samples. `/__ping` sends a Telegram test message; `/__track` runs tracking; `/__spyder` returns Spyder statistics and runs its tracker. These operations can send real messages or change state, so do not invoke them as passive health checks.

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

MARKET FLOW includes derivatives, funding, open interest, liquidations, movers, chains/ETF, Hyperliquid whales, options, macro, charts, watchlists, risk calculators, paper trading, and research views. MEME TRENCH adds token and chain filters, inflow/outflow tables, safety information, and a live buy feed. These panels are heuristics or third-party data, not verified trading recommendations; a safety label is not a guarantee.

### Data flow and integrations

* The MARKET FLOW view uses public CoinGecko, DefiLlama, alternative.me and Binance feeds (including browser WebSockets).
* The MEME TRENCH snapshot job uses GeckoTerminal pool/trade data and GoPlus token safety checks. The browser also polls GeckoTerminal and DexScreener while the page is open.
* Hyperliquid public data powers wallet/position-related panels.
* ETF panels use `btcetfdata.com` and `xoomar.com`; the ETH ETF request requires `XOOMAR_KEY`.
* Optional browser alerts may use user-configured browser storage/Telegram; they are client-side features, not the main signal bot’s Telegram pipeline.
* Optional server-side Web Push uses the meme Worker's `PUSH` KV binding, `VAPID_PUBLIC`/`VAPID_PRIVATE` and a browser subscription. `.github/workflows/push-check.yml` invokes the protected rule checker with `PUSH_RUN_KEY`; browser permissions and a functioning schedule are still required.
* Some live data is rate-limited and delayed. A browser tab must stay open for browser polling; free public endpoints do not guarantee real-time delivery.

### Important files

| File | Responsibility |
|---|---|
| `meme-token/wrangler.jsonc` | Separate Worker/assets config for the meme-token site |
| `meme-token/worker.js` | Site/API Worker routes and static asset handling |
| `meme-token/site/index.html` | Main analytics UI |
| `meme-token/site/pro.js`, `site/ext.js` | Additional market panels, browser alerts, history, calculators and paper tools |
| `meme-token/site/quant.js`, `site/mquant.js`, `site/shell.js` | Quant/Learn views, Meme Quant view, and terminal navigation/settings |
| `meme-token/site/sw.js`, `push.js` | Browser service worker and server-side push subscriptions/rule checks |
| `meme-token/whale-buys.js` | GitHub Actions snapshot generator |
| `meme-token/hl-snapshot.js` | Generates a Hyperliquid leaderboard/vault snapshot for the site |
| `meme-token/whale-config.json` | Networks, pools, and collection thresholds |
| `meme-token/lib.js` | Shared HTTP and token-safety helpers |
| `meme-token/whale-state.json` | Generated/persisted snapshot state |
| `meme-token/wallets.json` | Optional wallet labels |
| `meme-token/scan.js` | Separate manual scanner; supports a dry-run mode |
| `meme-token/quant-bot.js`, `meme-quant-bot.js`, `quant-backtest.mjs` | Quant/paper-trading and research tools; check each config before running |
| `meme-token/bybit-proxy/worker.js`, `meme-token/bybit-proxy/wrangler.jsonc` | Separate Bybit proxy Worker |

The Bybit proxy has its own deployment workflow. Both `meme-token/quant-bot.js` and the main signal bot try this proxy before direct Bybit hosts for supported market data. The proxy permits only GET requests to the Bybit market tickers and kline paths; open interest remains direct.

### Meme paper bots and state

* `quant-bot.js` runs in the 30-minute meme workflow. It simulates momentum, mean-reversion and funding-fade strategies. Results are saved in `meme-token/site/quant.json` and displayed by `site/quant.js`; fees, slippage and funding are part of the simulated calculation.
* `meme-quant-bot.js` runs in the five-minute workflow. Its paper strategies include whale-follow, volume breakout and dip reclaim. State is stored under KV key `mq` in the meme Worker's `PUSH` binding; the UI reads `/api/mq`, and the bot writes to `/api/mq/put` using `PUSH_RUN_KEY`.
* `site/data.json` and `site/hl-snap.json` are generated snapshot outputs. Older snapshots or a failed scheduled workflow can make displayed data stale; browser feeds are separate and have their own provider/rate-limit dependencies.

## `paper-bot/`

The standalone paper bot uses Bybit public data and local JSON state. It has a fake-money account and risk/drawdown limits; it does not contain exchange order execution or require exchange API keys. Optional Telegram alerts use GitHub Actions secrets. See [`paper-bot/README.md`](paper-bot/README.md) and `paper-bot/config.json` before running or resetting state.

The checked-in configuration starts at $100 paper balance, risks 1% per trade, and sets a 3% drawdown halt, a maximum of three open trades and four new trades per day. Its workflow runs at minutes `02,17,32,47` UTC and commits `state.json` when it changes. These are simulation settings, not profit or loss guarantees.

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

Key settings: `BASE_RPC_URL` selects the Base RPC endpoint and `DB_PATH` selects the SQLite file. The USDC contract and six-decimal precision are defined in `settlement/core.js`. See `settlement/server.js` and `settlement/package.json` for routes and run scripts. Tests are in `settlement/core.test.js`. The prototype is not a production-ready payments system.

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

The meme Worker also uses optional `HELIUS_KEY` for Solana whale data, `XOOMAR_KEY` for its ETH ETF feed, `PUSH_RUN_KEY` for protected scheduled operations, and `VAPID_PRIVATE` for Web Push; `VAPID_PUBLIC` is a public configuration value. A feature may be unavailable when its provider key or binding is not configured.

## Third-party services and purpose

| Service | Used by | Purpose |
|---|---|---|
| Cloudflare Workers / KV | Main bot, meme site, Bybit proxy | Cron execution, HTTP APIs, static assets and persistent app state |
| GitHub Actions / GitHub Pages | All scheduled workflows and screener site | Scheduled jobs, deployments and static hosting |
| Bybit public API | Main signal bot, paper bot, proxy tools | Tickers, candles, funding and open-interest market data |
| Binance public REST/WebSockets | Screener and meme-token MARKET FLOW | Browser market prices, derivatives, liquidations and charts |
| Hyperliquid public API | Wallet tools and screener/meme features | Candles, positions, fills and public wallet data; not used for Telegram trade tracking |
| Telegram Bot API | Main signal bot and optional paper/browser alerts | Bot notifications; not used for exchange execution |
| QuickChart | Main signal bot | Renders chart images from selected market data |
| CoinGecko / DefiLlama / alternative.me | Meme-token MARKET FLOW | Market cap, sector/chain, and sentiment data |
| GeckoTerminal / DexScreener / GoPlus | Meme-token analytics | Pool/trade snapshots, live pair data, token safety checks |
| btcetfdata.com / xoomar.com | Meme-token ETF panels | ETF-related data feeds |
| Deribit / Polymarket | Meme-token Worker | Options data via `/api/options`; prediction-market data via `/api/macro` |
| Helius / Jupiter | Meme-token Worker | Optional Solana swap/whale data via `/api/sol-whales` |
| Coin Metrics / mempool.space / public RPC providers | Meme-token browser panels | On-chain metrics, network and fee information |
| Web Push services | Meme-token Worker and browser | Optional subscribed-device notifications using VAPID |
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
* If a token or key is exposed, revoke/rotate it with the relevant provider; deleting it from a message or file alone does not invalidate it.
* If alerts stop, inspect Worker logs and `health:track`; a high confirmation threshold, daily cap, untouched entry, provider outage or quota may each prevent alerts. A missing alert is not proof of a KV list failure.
* GitHub workflows commit generated state, so fetch remote changes before pushing local commits. Avoid overwriting workflow updates.

### Read-only diagnostics

Run from the root after confirming the authenticated account and intended `TRADES` namespace:

```bash
npx wrangler tail --format pretty
npx wrangler kv key get health:track --binding TRADES --remote
npx wrangler kv key get o:index --binding TRADES --remote
```

Logs and KV records can contain trade or operational data; do not share secrets. Avoid frequent KV list requests, especially on a free plan. A live tail shows events only while connected, and a clean tail does not prove all notifications are delivered.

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
