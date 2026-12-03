import dotenv from "dotenv";
import path from "node:path";
import {
  computeQuoteDeviationPct,
  computeRealizedVolatilityPct,
  recommendSafeMaxSizeUsd,
  type LadderQuote,
} from "../src/lib/riskMath.js";
import {
  fetchMegafilterPools,
  fetchPoolOhlcvMinute,
  parseMegafilterPools,
  resolvePoolDecimals,
  type ParsedPool,
} from "../src/server/coingecko.js";
import { fetchJupiterOrder } from "../src/server/jupiter.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDC_DECIMALS = 6;
const LADDER_SIZES_USD = [100, 1000, 10000] as const;

async function pickPools(): Promise<ParsedPool[]> {
  // a) 1 tokenized-stock pool using quote_token_preset=rwa_stock (falling back to trending if empty)
  let rwaPools: ParsedPool[] = [];
  try {
    const rwaRes = await fetchMegafilterPools({
      page: 1,
      sort: "h24_volume_usd_desc",
      quoteTokenPreset: "rwa_stock",
    });
    rwaPools = parseMegafilterPools(rwaRes);
  } catch {
    rwaPools = [];
  }

  if (rwaPools.length === 0) {
    const fallbackRes = await fetchMegafilterPools({
      page: 1,
      sort: "m5_trending",
      reserveInUsdMin: 25000,
    });
    rwaPools = parseMegafilterPools(fallbackRes);
  }

  // b) 1 trending long-tail Solana pool using sort=h24_volume_usd_desc and reserve_in_usd_min=25000
  const longTailRes = await fetchMegafilterPools({
    page: 1,
    sort: "h24_volume_usd_desc",
    reserveInUsdMin: 25000,
  });
  const longTailPools = parseMegafilterPools(longTailRes);

  const selected: ParsedPool[] = [];
  if (rwaPools[0]) {
    selected.push(rwaPools[0]);
  }
  const second = longTailPools.find((p) => p.poolAddress !== selected[0]?.poolAddress);
  if (second) {
    selected.push(second);
  }

  return selected;
}

async function analyzePool(rawPool: ParsedPool) {
  const pool = await resolvePoolDecimals(rawPool);
  const ohlcv = await fetchPoolOhlcvMinute(pool.poolAddress);
  const volatilityPct = computeRealizedVolatilityPct(ohlcv);

  const ladderQuotes: LadderQuote[] = [];
  const deviationsBySize: Record<number, string> = {};
  let router = "N/A";

  for (const sizeUsd of LADDER_SIZES_USD) {
    const atomicUsdc = Math.round(sizeUsd * 10 ** USDC_DECIMALS);
    try {
      const order = await fetchJupiterOrder({
        inputMint: USDC_MINT,
        outputMint: pool.baseTokenAddress,
        amount: atomicUsdc,
      });

      if (order.router) {
        router = order.router;
      }

      const outAmount = Number(order.outAmount);
      const decimals = pool.decimals ?? 6;
      const outTokens = outAmount / 10 ** decimals;
      const effectivePriceUsd = outTokens > 0 ? sizeUsd / outTokens : 0;

      const deviationPct = computeQuoteDeviationPct(
        pool.baseTokenPriceUsd,
        effectivePriceUsd,
      );
      const impactPct =
        order.priceImpactPct !== undefined && order.priceImpactPct !== null
          ? Math.abs(Number(order.priceImpactPct))
          : Math.abs(deviationPct);

      ladderQuotes.push({ sizeUsd, impactPct });
      deviationsBySize[sizeUsd] = `${deviationPct >= 0 ? "+" : ""}${deviationPct.toFixed(2)}%`;
    } catch {
      ladderQuotes.push({ sizeUsd, impactPct: null });
      deviationsBySize[sizeUsd] = "ERR";
    }
  }

  const { safeMaxSizeUsd, riskTier } = recommendSafeMaxSizeUsd(
    ladderQuotes,
    pool.reserveInUsd,
  );

  return {
    Pool: `${pool.symbol} (${pool.poolAddress.slice(0, 6)}...)`,
    "Reserve USD": `$${Math.round(pool.reserveInUsd).toLocaleString("en-US")}`,
    "5m Vol %": `${volatilityPct.toFixed(2)}%`,
    Router: router,
    "Dev $100": deviationsBySize[100] ?? "N/A",
    "Dev $1k": deviationsBySize[1000] ?? "N/A",
    "Dev $10k": deviationsBySize[10000] ?? "N/A",
    "Safe Max USD": `$${safeMaxSizeUsd.toLocaleString("en-US")}`,
    "Risk Tier": riskTier,
  };
}

async function main() {
  const pools = await pickPools();
  if (pools.length === 0) {
    console.error("No Solana pools returned from CoinGecko megafilter.");
    process.exit(1);
  }

  const rows = [];
  for (const pool of pools) {
    rows.push(await analyzePool(pool));
  }

  console.table(rows);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("Smoke test failed:", message);
  process.exit(1);
});
