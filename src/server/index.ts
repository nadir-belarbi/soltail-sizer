import dotenv from "dotenv";
import express from "express";
import path from "node:path";
import {
  computePoolImpactRatio,
  computeQuoteDeviationPct,
  computeRealizedVolatilityPct,
  recommendSafeMaxSizeUsd,
  type LadderQuote,
} from "../lib/riskMath.js";
import {
  fetchMegafilterPools,
  fetchPoolOhlcvMinute,
  fetchSolanaTokenDecimals,
  parseMegafilterPools,
  type ParsedPool,
} from "./coingecko.js";
import { fetchJupiterOrder } from "./jupiter.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const app = express();
const PORT = 3001;
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDC_DECIMALS = 6;
const CACHE_TTL_MS = 30_000;

const MAJOR_SYMBOLS = new Set(["SOL", "WSOL", "USDC", "USDT", "PYUSD", "USDS", "USD1"]);

interface PoolCacheEntry {
  expiresAt: number;
  pools: ParsedPool[];
}

const poolCache = new Map<string, PoolCacheEntry>();

app.get("/api/pools", async (req, res) => {
  const category = req.query.category === "xstocks" ? "xstocks" : "longtail";
  const now = Date.now();
  const cached = poolCache.get(category);
  if (cached && cached.expiresAt > now) {
    res.json({ category, cached: true, pools: cached.pools });
    return;
  }

  try {
    let pools: ParsedPool[] = [];

    if (category === "xstocks") {
      const response = await fetchMegafilterPools({
        page: 1,
        sort: "h24_volume_usd_desc",
        quoteTokenPreset: "rwa_stock",
        checks: null,
      });
      pools = parseMegafilterPools(response).sort(
        (a, b) => b.volume24hUsd - a.volume24hUsd,
      );
    } else {
      const response = await fetchMegafilterPools({
        page: 1,
        sort: "h24_volume_usd_desc",
        reserveInUsdMin: 20000,
        reserveInUsdMax: 1500000,
        h24VolumeUsdMin: 15000,
      });
      pools = parseMegafilterPools(response).filter(
        (p) => !MAJOR_SYMBOLS.has(p.symbol.toUpperCase()),
      );
    }

    poolCache.set(category, {
      expiresAt: now + CACHE_TTL_MS,
      pools,
    });

    res.json({ category, cached: false, pools });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to fetch pools";
    res.status(502).json({ error: message });
  }
});

app.get("/api/analyze", async (req, res) => {
  const poolAddress = String(req.query.poolAddress ?? "").trim();
  const baseMint = String(req.query.baseMint ?? "").trim();
  const referencePriceUsd = Number(req.query.referencePriceUsd ?? 0);
  const reserveUsd = Number(req.query.reserveUsd ?? 0);
  const rawDecimals = Number(req.query.baseDecimals);
  const rawSizes = String(req.query.sizes ?? "100,500,2500,10000,25000");

  if (!poolAddress || !baseMint) {
    res.status(400).json({ error: "poolAddress and baseMint are required" });
    return;
  }

  const sizes = rawSizes
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (sizes.length === 0) {
    res.status(400).json({ error: "At least one positive size is required" });
    return;
  }

  try {
    const [ohlcv, resolvedDecimals] = await Promise.all([
      fetchPoolOhlcvMinute(poolAddress),
      Number.isInteger(rawDecimals) && rawDecimals >= 0
        ? Promise.resolve(rawDecimals)
        : fetchSolanaTokenDecimals(baseMint),
    ]);

    const decimals = resolvedDecimals ?? 6;
    const volatilityPct = computeRealizedVolatilityPct(ohlcv);

    const ladder = await Promise.all(
      sizes.map(async (sizeUsd) => {
        const atomicUsdc = Math.round(sizeUsd * 10 ** USDC_DECIMALS);
        const poolImpactRatioPct = computePoolImpactRatio(sizeUsd, reserveUsd);

        try {
          const order = await fetchJupiterOrder({
            inputMint: USDC_MINT,
            outputMint: baseMint,
            amount: atomicUsdc,
          });

          const outTokens = Number(order.outAmount) / 10 ** decimals;
          const effectiveExecutionPriceUsd = outTokens > 0 ? sizeUsd / outTokens : 0;
          const deviationPct = computeQuoteDeviationPct(
            referencePriceUsd,
            effectiveExecutionPriceUsd,
          );
          const impactPct =
            order.priceImpactPct !== undefined && order.priceImpactPct !== null
              ? Math.abs(Number(order.priceImpactPct))
              : Math.abs(deviationPct);

          let status: "PASS" | "CAUTION" | "AVOID" = "PASS";
          if (impactPct > 1.5 || poolImpactRatioPct > 2) {
            status = "AVOID";
          } else if (impactPct > 0.5 || poolImpactRatioPct > 1) {
            status = "CAUTION";
          }

          return {
            sizeUsd,
            effectiveExecutionPriceUsd,
            deviationPct,
            poolImpactRatioPct,
            impactPct,
            router: order.router ?? "jupiter",
            status,
            error: null as string | null,
          };
        } catch (err: unknown) {
          return {
            sizeUsd,
            effectiveExecutionPriceUsd: null as number | null,
            deviationPct: null as number | null,
            poolImpactRatioPct,
            impactPct: null as number | null,
            router: "N/A",
            status: "AVOID" as const,
            error: err instanceof Error ? err.message : "Quote failed",
          };
        }
      }),
    );

    const ladderQuotes: LadderQuote[] = ladder.map((row) => ({
      sizeUsd: row.sizeUsd,
      impactPct: row.impactPct,
    }));

    const { safeMaxSizeUsd, riskTier } = recommendSafeMaxSizeUsd(
      ladderQuotes,
      reserveUsd,
    );

    const closes = ohlcv
      .map((c) => c[4])
      .filter((c) => Number.isFinite(c) && c > 0);

    res.json({
      poolAddress,
      baseMint,
      baseDecimals: decimals,
      referencePriceUsd,
      reserveUsd,
      volatilityPct,
      safeMaxSizeUsd,
      riskTier,
      closes,
      ladder,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Analysis failed";
    res.status(502).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`SolTail Sizer API proxy listening on http://localhost:${PORT}`);
});
