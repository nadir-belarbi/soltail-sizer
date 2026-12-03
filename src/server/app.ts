import express, { type NextFunction, type Request, type Response } from "express";
import {
  classifyLadderRowStatus,
  computePoolImpactRatio,
  computeQuoteDeviationPct,
  computeRealizedVolatilityPct,
  recommendSafeMaxSizeUsd,
  type LadderQuote,
} from "../lib/riskMath.js";
import {
  buildAnalyzeCacheKey,
  isValidSolanaAddress,
  parseAndValidateSizes,
  validateUsdAmount,
} from "../lib/validation.js";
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
  JupiterRateLimitError,
} from "./jupiter.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDC_DECIMALS = 6;
const CACHE_TTL_MS = 30_000;

const MAJOR_SYMBOLS = new Set(["SOL", "WSOL", "USDC", "USDT", "PYUSD", "USDS", "USD1"]);

interface PoolCacheEntry {
  expiresAt: number;
  pools: ParsedPool[];
}

interface AnalyzeCacheEntry {
  expiresAt: number;
  payload: unknown;
}

export function createApp() {
  const app = express();
  app.use(express.json());

  // Handle malformed JSON request bodies cleanly with 400
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ error: "Malformed JSON request body" });
      return;
    }
    next(err);
  });

  const poolCache = new Map<string, PoolCacheEntry>();
  const analyzeCache = new Map<string, AnalyzeCacheEntry>();

  app.get("/api/pools", async (req, res) => {
    const rawCat = req.query.category;
    if (rawCat !== undefined && rawCat !== "xstocks" && rawCat !== "longtail") {
      res.status(400).json({ error: "Invalid category. Must be 'xstocks' or 'longtail'." });
      return;
    }
    const category = rawCat === "xstocks" ? "xstocks" : "longtail";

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
    const rawReserve = req.query.reserveUsd;
    const rawRefPrice = req.query.referencePriceUsd;
    const rawDecimals = Number(req.query.baseDecimals);
    const rawSizes = req.query.sizes ?? "100,1000,5000,25000";

    if (!isValidSolanaAddress(poolAddress)) {
      res.status(400).json({ error: "Invalid or missing poolAddress" });
      return;
    }
    if (!isValidSolanaAddress(baseMint)) {
      res.status(400).json({ error: "Invalid or missing baseMint" });
      return;
    }

    const reserveUsd = Number(rawReserve);
    if (!Number.isFinite(reserveUsd) || reserveUsd <= 0) {
      res.status(400).json({ error: "reserveUsd must be a positive finite number" });
      return;
    }

    const referencePriceUsd =
      rawRefPrice !== undefined && String(rawRefPrice).trim() !== ""
        ? Number(rawRefPrice)
        : 0;
    if (!Number.isFinite(referencePriceUsd) || referencePriceUsd < 0) {
      res.status(400).json({ error: "referencePriceUsd must be a non-negative finite number" });
      return;
    }

    const sizesValidation = parseAndValidateSizes(String(rawSizes));
    if (!sizesValidation.ok) {
      res.status(400).json({ error: sizesValidation.error });
      return;
    }
    const sizes = sizesValidation.value;

    const cacheKey = buildAnalyzeCacheKey({
      poolAddress,
      baseMint,
      reserveUsd,
      referencePriceUsd,
      sizes,
    });
    const now = Date.now();
    const cachedAnalysis = analyzeCache.get(cacheKey);
    if (cachedAnalysis && cachedAnalysis.expiresAt > now) {
      res.json(cachedAnalysis.payload);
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

      let rateLimited = false;
      const ladder = [];

      for (const sizeUsd of sizes) {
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

          ladder.push({
            sizeUsd,
            effectiveExecutionPriceUsd,
            deviationPct,
            poolImpactRatioPct,
            impactPct,
            router: order.router ?? "jupiter",
            status,
            error: null as string | null,
          });
        } catch (err: unknown) {
          if (err instanceof JupiterRateLimitError) {
            rateLimited = true;
          }
          ladder.push({
            sizeUsd,
            effectiveExecutionPriceUsd: null as number | null,
            deviationPct: null as number | null,
            poolImpactRatioPct,
            impactPct: null as number | null,
            router: "N/A",
            status: "AVOID" as const,
            error: err instanceof Error ? err.message : "Quote failed",
          });
        }
      }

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

      const payload = {
        poolAddress,
        baseMint,
        baseDecimals: decimals,
        referencePriceUsd,
        reserveUsd,
        volatilityPct,
        safeMaxSizeUsd,
        riskTier,
        rateLimited,
        closes,
        ladder,
      };

      if (!rateLimited) {
        analyzeCache.set(cacheKey, {
          expiresAt: Date.now() + CACHE_TTL_MS,
          payload,
        });
      }

      res.json(payload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Analysis failed";
      res.status(502).json({ error: message });
    }
  });

  app.post("/api/order", async (req, res) => {
    const body = (req.body ?? {}) as {
      inputMint?: unknown;
      outputMint?: unknown;
      amountUsd?: unknown;
      taker?: unknown;
    };

    if (!isValidSolanaAddress(body.inputMint)) {
      res.status(400).json({ error: "Invalid or missing inputMint" });
      return;
    }
    if (!isValidSolanaAddress(body.outputMint)) {
      res.status(400).json({ error: "Invalid or missing outputMint" });
      return;
    }
    if (!isValidSolanaAddress(body.taker)) {
      res.status(400).json({ error: "Invalid or missing taker wallet address" });
      return;
    }

    const amountValidation = validateUsdAmount(body.amountUsd);
    if (!amountValidation.ok) {
      res.status(400).json({ error: amountValidation.error });
      return;
    }

    const atomicUsdc = Math.round(amountValidation.value * 10 ** USDC_DECIMALS);

    try {
      const order = await buildOrderWithTaker({
        inputMint: body.inputMint.trim(),
        outputMint: body.outputMint.trim(),
        amount: atomicUsdc,
        taker: body.taker.trim(),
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
      if (err instanceof JupiterRateLimitError) {
        res.status(429).json({ error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : "Failed to build Jupiter order";
      res.status(502).json({ error: message });
    }
  });

  app.post("/api/execute", async (req, res) => {
    const body = (req.body ?? {}) as {
      signedTransaction?: unknown;
      requestId?: unknown;
    };

    if (
      typeof body.signedTransaction !== "string" ||
      !body.signedTransaction.trim() ||
      typeof body.requestId !== "string" ||
      !body.requestId.trim()
    ) {
      res.status(400).json({ error: "signedTransaction and requestId are required" });
      return;
    }

    try {
      const result = await executeSignedOrder({
        signedTransaction: body.signedTransaction.trim(),
        requestId: body.requestId.trim(),
      });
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

  return app;
}
