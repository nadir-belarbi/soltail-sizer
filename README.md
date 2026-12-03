# SolTail Sizer

A pre-trade execution and position-sizing workbench for Solana long-tail tokens and tokenized stocks (**xStocks / RWA pools**). Traders inspect real pool liquidity depth, 5-minute realized volatility, and multi-size **Jupiter Swap v2** execution impact before signing a single Solana transaction.

- **Live Demo URL:** `https://your-site.netlify.app` *(replace after Netlify deploy)*
- **Demo Video URL (<= 3 min):** `https://your-video-link` *(replace before submission)*

---

## Why SolTail Sizer

On Solana, long-tail tokens and tokenized equities (`TSLAx`, `NVDAx`, `AAPLx`, `SPYx`, `BRK.Bx`, etc.) often trade across fragmented CLMM/AMM pools with thin depth and sudden 5-minute volatility spikes. Traders who size orders blindly from a spot ticker price routinely suffer 3%–50%+ slippage or eat a large fraction of pool reserves. SolTail Sizer pairs **CoinGecko Pro Onchain** pool & OHLCV telemetry with **Jupiter Swap v2** multi-size order ladders so you know your exact execution deviation and safe maximum order size before your wallet ever prompts to sign.

---

## How CoinGecko API Is Used

All CoinGecko calls run strictly server-side (`src/server/coingecko.ts`) using `x-cg-pro-api-key`:

- **`GET /onchain/search/pools?network=solana`** — Discovers verified Solana tokenized-stock pools (`TSLAx`, `NVDAx`, `AAPLx`, `SPYx`, `MSTRx`, `BRK.Bx`, `AMZNx`, `GOOGLx`, `METAx`, `QQQx`) paired with `USDC`, `USDT`, or `SOL`, deduplicated by base mint (highest liquidity) and sorted by 24h volume.
- **`GET /onchain/pools/megafilter`** (`networks=solana`, `reserve_in_usd_min=20000`, `reserve_in_usd_max=1500000`, `h24_volume_usd_min=15000`, `checks=good_gt_score,on_coingecko`) — Curates genuine long-tail Solana pools where position sizing matters, filtering out major SOL/stablecoin-only pairs.
- **`GET /onchain/networks/solana/pools/{pool_address}/ohlcv/minute?aggregate=5&limit=60&currency=usd`** — Pulls 60 recent 5-minute candles to render the close-price sparkline and compute realized volatility.
- **`GET /onchain/networks/solana/tokens/{address}`** — Fallback token decimal resolution when omitted from `included` attributes.

---

## How Solana & Jupiter Swap v2 Are Used

- **Indicative Size Ladder (`GET https://api.jup.ag/swap/v2/order` without `taker`):** Quotes `$100`, `$1,000`, `$5,000`, `$25,000` (plus any custom USD sizes) from USDC into the pool's base mint, surfacing effective execution price and router (`metis`, `jupiterz` RFQ, etc.) through a 1 RPS pacer + HTTP 429 retry/backoff.
- **Wallet-Signed Execution (`POST /api/order` → Wallet → `POST /api/execute`):**
  1. Connected Solana wallet (`Phantom`, `Solflare`, or Wallet Standard) supplies `taker` public key.
  2. Server requests `/swap/v2/order` with `taker` and returns the base64 `VersionedTransaction` + `requestId` (handling empty-transaction `errorCode` responses cleanly).
  3. Client deserializes with `VersionedTransaction.deserialize()`, requests `signTransaction(tx)` without mutating instructions, and submits to `POST /api/execute` (`/swap/v2/execute`).
  4. Displays live execution state (`Building Jupiter Order` → `Waiting for Wallet Signature` → `Landing Transaction` → `Confirmed`) and a clickable `https://solscan.io/tx/<signature>` link.

---

## Risk Engine & Validation Guardrails

Pure deterministic risk math lives in `src/lib/riskMath.ts`:

- **Quote Deviation %:** `((effectiveExecutionPriceUsd - referencePriceUsd) / referencePriceUsd) * 100`
- **Pool Impact Ratio %:** `(tradeSizeUsd / reserveUsd) * 100`
- **5m Realized Volatility %:** Standard deviation of log returns across recent 5-minute OHLCV closes (`* 100`)
- **Row Status Thresholds (`classifyLadderRowStatus`):**
  - `PASS`: `|deviationPct| <= 1.5%` **AND** `poolImpactRatioPct <= 2.0%`
  - `CAUTION`: (`1.5% < |deviationPct| <= 4.0%` **OR** `2.0% < poolImpactRatioPct <= 5.0%`) without exceeding `AVOID`
  - `AVOID`: `|deviationPct| > 4.0%` **OR** `poolImpactRatioPct > 5.0%` **OR** quote unavailable
- **Pool Risk Tier (`recommendSafeMaxSizeUsd`):**
  - `AVOID`: No ladder size achieves `PASS` (`safeMaxSizeUsd = 0`)
  - `HIGH`: `safeMaxSizeUsd <= $500` **OR** `5mVol >= 4.0%` **OR** smallest quote `|deviationPct| > 3.0%`
  - `MODERATE`: `safeMaxSizeUsd <= $2,500` **OR** `5mVol >= 1.5%` **OR** smallest quote `|deviationPct| > 1.0%`
  - `LOW`: `safeMaxSizeUsd > $2,500` **AND** `5mVol < 1.5%` **AND** smallest quote `|deviationPct| <= 1.0%`
- **Validation & Secret Isolation:** Shared strict validation (`$1`–`$10,000,000`, max 2 decimals, base58 Solana addresses) in `src/lib/validation.ts` enforced on both client and server. `COINGECKO_API_KEY` and `JUPITER_API_KEY` are read strictly server-side and never exposed in `VITE_*` variables or client bundles.

---

## Run Locally & Test

1. Copy `.env.example` to `.env.local` and fill in your API keys:
   ```bash
   cp .env.example .env.local
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run the unit & API validation test suite (25 tests):
   ```bash
   npm test
   ```
4. Run the live CoinGecko + Jupiter v2 CLI smoke test:
   ```bash
   npm run smoke
   ```
5. Start the local Express proxy (`:3001`) + Vite frontend (`:5173`):
   ```bash
   npm run dev
   ```

---

## Deploy on Netlify

The repository includes `netlify.toml` and `netlify/functions/api.ts` wrapping the Express app via `serverless-http`.

1. Connect the repository to Netlify (`npm run build`, publish directory `dist`).
2. Add these environment variables in **Netlify Site Settings → Environment Variables**:
   - `COINGECKO_API_KEY` — CoinGecko Analyst / Pro API key
   - `JUPITER_API_KEY` — Jupiter Swap API v2 key
   - `SOLANA_RPC_URL` — Solana Mainnet RPC URL *(optional)*

---

[Data powered by CoinGecko API](https://www.coingecko.com/en/api)
