import dotenv from "dotenv";
import express from "express";
import path from "node:path";
import {
  classifyLadderRowStatus,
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
  fetchXStocksPools,
  parseMegafilterPools,
  type ParsedPool,
} from "./coingecko.js";
import {
  buildOrderWithTaker,
  executeSignedOrder,
  fetchJupiterOrder,
  JupiterOrderError,
} from "./jupiter.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const app = express();
app.use(express.json());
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
      pools = await fetchXStocksPools();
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

          const status = classifyLadderRowStatus(deviationPct, poolImpactRatioPct);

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
      deviationPct: row.deviationPct,
    }));

    const { safeMaxSizeUsd, riskTier } = recommendSafeMaxSizeUsd(
      ladderQuotes,
      reserveUsd,
      1.5,
      volatilityPct,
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

app.post("/api/order", async (req, res) => {
  const { inputMint, outputMint, amountUsd, taker } = req.body as {
    inputMint?: string;
    outputMint?: string;
    amountUsd?: number;
    taker?: string;
  };

  if (!inputMint || !outputMint || !taker || !Number.isFinite(amountUsd) || (amountUsd ?? 0) <= 0) {
    res.status(400).json({ error: "inputMint, outputMint, taker, and positive amountUsd are required" });
    return;
  }

  const atomicUsdc = Math.round((amountUsd as number) * 10 ** USDC_DECIMALS);

  try {
    const order = await buildOrderWithTaker({
      inputMint,
      outputMint,
      amount: atomicUsdc,
      taker,
    });

    res.json({
      requestId: order.requestId ?? "",
      transaction: order.transaction,
      inAmount: order.inAmount,
      outAmount: order.outAmount,
      router: order.router ?? "jupiter",
      feeBps: order.feeBps ?? 0,
      gasless: order.gasless ?? false,
    });
  } catch (err: unknown) {
    if (err instanceof JupiterOrderError) {
      res.status(400).json({
        error: err.message,
        errorCode: err.errorCode ?? null,
        router: err.router ?? null,
      });
      return;
    }
    const message = err instanceof Error ? err.message : "Failed to build Jupiter order";
    res.status(502).json({ error: message });
  }
});

app.post("/api/execute", async (req, res) => {
  const { signedTransaction, requestId } = req.body as {
    signedTransaction?: string;
    requestId?: string;
  };

  if (!signedTransaction || !requestId) {
    res.status(400).json({ error: "signedTransaction and requestId are required" });
    return;
  }

  try {
    const result = await executeSignedOrder({ signedTransaction, requestId });
    res.json({
      status: result.status,
      signature: result.signature ?? null,
      slot: result.slot ?? null,
      error: result.error ?? null,
      code: result.code ?? null,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to execute Jupiter order";
    res.status(502).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`SolTail Sizer API proxy listening on http://localhost:${PORT}`);
});
