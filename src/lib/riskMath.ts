export type OhlcvCandle = [
  timestamp: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
];

export type RiskTier = "LOW" | "MODERATE" | "HIGH" | "AVOID";

export interface LadderQuote {
  sizeUsd: number;
  impactPct?: number | null;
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
 * Recommends the highest order size (USD) from a ladder of quotes that stays
 * at or below `maxImpactPct` and within 2% of pool USD reserves, along with a risk tier.
 */
export function recommendSafeMaxSizeUsd(
  ladderQuotes: readonly LadderQuote[],
  reserveUsd: number,
  maxImpactPct = 1.5,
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
  let bestImpactPct = 0;

  for (const quote of ladderQuotes) {
    if (
      !quote ||
      !Number.isFinite(quote.sizeUsd) ||
      quote.sizeUsd <= 0 ||
      quote.impactPct === null ||
      quote.impactPct === undefined ||
      !Number.isFinite(quote.impactPct) ||
      quote.impactPct < 0
    ) {
      continue;
    }

    const poolRatioPct = computePoolImpactRatio(quote.sizeUsd, reserveUsd);
    if (quote.impactPct <= maxImpactPct && poolRatioPct <= 2) {
      if (quote.sizeUsd > bestSizeUsd) {
        bestSizeUsd = quote.sizeUsd;
        bestImpactPct = quote.impactPct;
      }
    }
  }

  if (bestSizeUsd <= 0) {
    return { safeMaxSizeUsd: 0, riskTier: "AVOID" };
  }

  let riskTier: RiskTier;
  if (bestImpactPct <= 0.5) {
    riskTier = "LOW";
  } else if (bestImpactPct <= 1.0) {
    riskTier = "MODERATE";
  } else {
    riskTier = "HIGH";
  }

  return { safeMaxSizeUsd: bestSizeUsd, riskTier };
}
