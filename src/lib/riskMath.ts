export type OhlcvCandle = [
  timestamp: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
];

export type RiskTier = "LOW" | "MODERATE" | "HIGH" | "AVOID";
export type LadderStatus = "PASS" | "CAUTION" | "AVOID";

export interface LadderQuote {
  sizeUsd: number;
  impactPct?: number | null;
  deviationPct?: number | null;
}

export interface SafeMaxSizeResult {
  safeMaxSizeUsd: number;
  riskTier: RiskTier;
}

/**
 * Computes the percentage spread between the CoinGecko reference price
 * and the Jupiter effective execution price.
 * Returns 0 if either price is non-finite or <= 0.
 */
export function computeQuoteDeviationPct(
  referencePriceUsd: number,
  effectiveExecutionPriceUsd: number,
): number {
  if (
    !Number.isFinite(referencePriceUsd) ||
    !Number.isFinite(effectiveExecutionPriceUsd) ||
    referencePriceUsd <= 0 ||
    effectiveExecutionPriceUsd <= 0
  ) {
    return 0;
  }

  return ((effectiveExecutionPriceUsd - referencePriceUsd) / referencePriceUsd) * 100;
}

/**
 * Computes trade size as a percentage of pool USD reserves.
 * Returns 0 if tradeSizeUsd <= 0 or inputs are non-finite.
 * Returns 100 if tradeSizeUsd > 0 and reserveUsd <= 0.
 */
export function computePoolImpactRatio(
  tradeSizeUsd: number,
  reserveUsd: number,
): number {
  if (!Number.isFinite(tradeSizeUsd) || !Number.isFinite(reserveUsd) || tradeSizeUsd <= 0) {
    return 0;
  }
  if (reserveUsd <= 0) {
    return 100;
  }

  return (tradeSizeUsd / reserveUsd) * 100;
}

/**
 * Computes the realized volatility (%) as the standard deviation of
 * log returns across recent 5-minute OHLCV candles.
 * Returns 0 if fewer than 2 valid positive close prices are present.
 */
export function computeRealizedVolatilityPct(ohlcvList: readonly OhlcvCandle[]): number {
  if (!Array.isArray(ohlcvList) || ohlcvList.length < 2) {
    return 0;
  }

  const validCloses: number[] = [];
  for (const candle of ohlcvList) {
    if (Array.isArray(candle) && candle.length >= 5) {
      const close = candle[4];
      if (Number.isFinite(close) && close > 0) {
        validCloses.push(close);
      }
    }
  }

  if (validCloses.length < 2) {
    return 0;
  }

  const logReturns: number[] = [];
  for (let i = 1; i < validCloses.length; i++) {
    logReturns.push(Math.log(validCloses[i] / validCloses[i - 1]));
  }

  if (logReturns.length === 0) {
    return 0;
  }

  const mean = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / logReturns.length;

  return Math.sqrt(variance) * 100;
}

/**
 * Classifies a single ladder row status aligned with displayed columns:
 * - AVOID: |deviationPct| > 4.0% OR poolImpactRatioPct > 5.0% OR quote unavailable
 * - CAUTION: (|deviationPct| > 1.5% and <= 4.0%) OR (poolImpactRatioPct > 2.0% and <= 5.0%)
 * - PASS: |deviationPct| <= 1.5% AND poolImpactRatioPct <= 2.0%
 */
export function classifyLadderRowStatus(
  deviationPct: number | null | undefined,
  poolImpactRatioPct: number,
): LadderStatus {
  if (
    deviationPct === null ||
    deviationPct === undefined ||
    !Number.isFinite(deviationPct) ||
    !Number.isFinite(poolImpactRatioPct)
  ) {
    return "AVOID";
  }

  const absDev = Math.abs(deviationPct);
  if (absDev > 4.0 || poolImpactRatioPct > 5.0) {
    return "AVOID";
  }
  if (absDev > 1.5 || poolImpactRatioPct > 2.0) {
    return "CAUTION";
  }
  return "PASS";
}

/**
 * Recommends the highest order size (USD) from a ladder of quotes that passes
 * the impact/deviation thresholds and within 2% of pool USD reserves, along with a risk tier.
 */
export function recommendSafeMaxSizeUsd(
  ladderQuotes: readonly LadderQuote[],
  reserveUsd: number,
  maxImpactPct = 1.5,
  realizedVolatilityPct = 0,
): SafeMaxSizeResult {
  if (
    !Array.isArray(ladderQuotes) ||
    ladderQuotes.length === 0 ||
    !Number.isFinite(reserveUsd) ||
    reserveUsd <= 0 ||
    !Number.isFinite(maxImpactPct) ||
    maxImpactPct <= 0
  ) {
    return { safeMaxSizeUsd: 0, riskTier: "AVOID" };
  }

  let bestSizeUsd = 0;
  let smallestQuoteSize = Number.POSITIVE_INFINITY;
  let smallestQuoteAbsDev = 0;

  for (const quote of ladderQuotes) {
    if (!quote || !Number.isFinite(quote.sizeUsd) || quote.sizeUsd <= 0) {
      continue;
    }

    const effectiveDev =
      quote.deviationPct !== undefined && quote.deviationPct !== null
        ? quote.deviationPct
        : quote.impactPct;

    if (
      effectiveDev === null ||
      effectiveDev === undefined ||
      !Number.isFinite(effectiveDev)
    ) {
      continue;
    }

    const absDev = Math.abs(effectiveDev);
    if (quote.sizeUsd < smallestQuoteSize) {
      smallestQuoteSize = quote.sizeUsd;
      smallestQuoteAbsDev = absDev;
    }

    const poolRatioPct = computePoolImpactRatio(quote.sizeUsd, reserveUsd);
    const status = classifyLadderRowStatus(effectiveDev, poolRatioPct);

    if (status === "PASS" && absDev <= maxImpactPct && quote.sizeUsd > bestSizeUsd) {
      bestSizeUsd = quote.sizeUsd;
    }
  }

  if (bestSizeUsd <= 0) {
    return { safeMaxSizeUsd: 0, riskTier: "AVOID" };
  }

  const vol = Number.isFinite(realizedVolatilityPct) ? realizedVolatilityPct : 0;

  let riskTier: RiskTier;
  if (bestSizeUsd <= 500 || vol >= 4.0 || smallestQuoteAbsDev > 3.0) {
    riskTier = "HIGH";
  } else if (bestSizeUsd <= 2500 || vol >= 1.5 || smallestQuoteAbsDev > 1.0) {
    riskTier = "MODERATE";
  } else {
    riskTier = "LOW";
  }

  return { safeMaxSizeUsd: bestSizeUsd, riskTier };
}
