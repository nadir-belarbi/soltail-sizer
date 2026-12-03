# SolTail Sizer — Specification (CoinGecko Long Tail Hackathon: Trading & Financial Markets)

## Product Goal
A pre-trade execution and position-sizing workbench for Solana long-tail tokens and tokenized stocks (xStocks / RWA pools). Traders see real pool liquidity depth, recent OHLCV volatility, and live multi-size Jupiter Swap v2 execution impact before signing a single Solana transaction.

## Architecture & Security Rules
- Frontend: Vite + React + TypeScript + Tailwind CSS.
- Backend Proxy: Lightweight local Node/Express dev server (and later Netlify Functions) at `/api/*`.
- Strict Secret Isolation: `COINGECKO_API_KEY` and `JUPITER_API_KEY` are read ONLY on the server from `.env.local` / environment variables. Never expose keys in `VITE_*` variables, client bundles, logs, or git history.
- CoinGecko Attribution: Display "Data powered by CoinGecko API" with a link to `https://www.coingecko.com/en/api` in the app header/footer and below data tables.

## Verified External APIs

### 1. CoinGecko Analyst / Pro Onchain API
- Base URL: `https://pro-api.coingecko.com/api/v3`
- Auth Header: `x-cg-pro-api-key: <COINGECKO_API_KEY>`
- Pool Discovery (Tokenized Stocks & Long-Tail):
  - `GET /onchain/pools/megafilter`
  - Key params: `page=1`, `networks=solana`, `include=base_token,quote_token,dex`, `sort=h24_volume_usd_desc` (or `m5_trending`), `reserve_in_usd_min`, `h24_volume_usd_min`, `checks=good_gt_score,on_coingecko` (do NOT use `no_honeypot`, as it is unsupported on Solana).
  - For tokenized stocks tab, pass `quote_token_preset=rwa_stock` or filter trending Solana pools.
- Pool OHLCV Volatility:
  - `GET /onchain/networks/solana/pools/{pool_address}/ohlcv/minute?aggregate=5&limit=60&currency=usd`
  - Each candle in `ohlcv_list` is `[timestamp, open, high, low, close, volume]`.

### 2. Jupiter Swap API v2 (Meta-Aggregator)
- Base URL: `https://api.jup.ag/swap/v2`
- Auth Header: `x-api-key: <JUPITER_API_KEY>`
- Quote / Build Order:
  - `GET /order?inputMint=<mint>&outputMint=<mint>&amount=<atomic_units>`
  - Omit `taker` for indicative size-ladder quotes (`transaction` returns `null`, response includes `inAmount`, `outAmount`, `router`, `feeBps`, price impact).
  - Include `taker=<wallet_pubkey>` when the user clicks Execute so Jupiter returns a base64 `transaction` and `requestId`.
- Execute Signed Transaction:
  - `POST /execute` with JSON body `{ "signedTransaction": "<base64>", "requestId": "<id>" }`.
  - Returns `{ "status": "Success" | "Failed", "signature": "...", "slot": "..." }`.

## Core Risk Math (`src/lib/riskMath.ts`)
Pure, deterministic functions covered by Vitest unit tests:
1. `computeQuoteDeviationPct(referencePriceUsd, effectiveExecutionPriceUsd)` — % spread between CoinGecko reference price and Jupiter execution price.
2. `computePoolImpactRatio(tradeSizeUsd, reserveUsd)` — trade size as a % of pool USD reserves.
3. `computeRealizedVolatilityPct(ohlcvList)` — standard deviation of log returns across recent 5-minute candles.
4. `recommendSafeMaxSizeUsd(ladderQuotes, reserveUsd, maxImpactPct = 1.5)` — highest order size staying below the impact threshold and within 2% of pool reserves, returning a risk tier (`LOW` | `MODERATE` | `HIGH` | `AVOID`).
