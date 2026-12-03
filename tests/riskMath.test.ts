import { describe, expect, it } from "vitest";
import {
  computePoolImpactRatio,
  computeQuoteDeviationPct,
  computeRealizedVolatilityPct,
  recommendSafeMaxSizeUsd,
  type OhlcvCandle,
} from "../src/lib/riskMath.js";

describe("computeQuoteDeviationPct", () => {
  it("computes positive and negative percentage spreads accurately", () => {
    expect(computeQuoteDeviationPct(100, 102.5)).toBeCloseTo(2.5, 6);
    expect(computeQuoteDeviationPct(100, 98)).toBeCloseTo(-2.0, 6);
    expect(computeQuoteDeviationPct(50, 50)).toBe(0);
  });

  it("handles zero, negative, and non-finite prices safely", () => {
    expect(computeQuoteDeviationPct(0, 100)).toBe(0);
    expect(computeQuoteDeviationPct(100, 0)).toBe(0);
    expect(computeQuoteDeviationPct(-10, 100)).toBe(0);
    expect(computeQuoteDeviationPct(100, -5)).toBe(0);
    expect(computeQuoteDeviationPct(Number.NaN, 100)).toBe(0);
    expect(computeQuoteDeviationPct(100, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("computePoolImpactRatio", () => {
  it("computes trade size as a percentage of pool reserves", () => {
    expect(computePoolImpactRatio(1_000, 100_000)).toBeCloseTo(1.0, 6);
    expect(computePoolImpactRatio(2_500, 50_000)).toBeCloseTo(5.0, 6);
  });

  it("handles zero/negative reserves and invalid trade sizes safely", () => {
    expect(computePoolImpactRatio(0, 100_000)).toBe(0);
    expect(computePoolImpactRatio(-500, 100_000)).toBe(0);
    expect(computePoolImpactRatio(1_000, 0)).toBe(100);
    expect(computePoolImpactRatio(1_000, -10_000)).toBe(100);
    expect(computePoolImpactRatio(Number.NaN, 100_000)).toBe(0);
  });
});

describe("computeRealizedVolatilityPct", () => {
  it("computes standard deviation of log returns in percent", () => {
    const candles: OhlcvCandle[] = [
      [1700000000, 100, 102, 99, 100, 1000],
      [1700000300, 100, 105, 100, 105, 1200],
      [1700000600, 105, 105, 99, 100, 1100],
    ];
    const r1 = Math.log(105 / 100);
    const r2 = Math.log(100 / 105);
    const mean = (r1 + r2) / 2;
    const expected = Math.sqrt(((r1 - mean) ** 2 + (r2 - mean) ** 2) / 2) * 100;

    expect(computeRealizedVolatilityPct(candles)).toBeCloseTo(expected, 6);
  });

  it("returns 0 for empty, single-candle, or flat close arrays", () => {
    expect(computeRealizedVolatilityPct([])).toBe(0);
    expect(computeRealizedVolatilityPct([[1700000000, 10, 10, 10, 10, 100]])).toBe(0);
    expect(
      computeRealizedVolatilityPct([
        [1700000000, 10, 10, 10, 10, 100],
        [1700000300, 10, 10, 10, 10, 100],
      ]),
    ).toBe(0);
  });

  it("skips candles with non-positive or non-finite close prices", () => {
    const candles: OhlcvCandle[] = [
      [1700000000, 10, 10, 10, 0, 100],
      [1700000300, 10, 10, 10, -5, 100],
      [1700000600, 10, 10, 10, 10, 100],
    ];
    expect(computeRealizedVolatilityPct(candles)).toBe(0);
  });
});

describe("recommendSafeMaxSizeUsd", () => {
  it("selects the highest size below maxImpactPct and within 2% of reserves", () => {
    const ladder = [
      { sizeUsd: 500, impactPct: 0.2 },
      { sizeUsd: 1_500, impactPct: 0.8 },
      { sizeUsd: 2_500, impactPct: 1.2 }, // 2.5% of 100k reserves -> excluded by 2% reserve cap
      { sizeUsd: 1_800, impactPct: 1.6 }, // > 1.5% maxImpactPct -> excluded
    ];
    const result = recommendSafeMaxSizeUsd(ladder, 100_000, 1.5);
    expect(result).toEqual({ safeMaxSizeUsd: 1_500, riskTier: "MODERATE" });
  });

  it("assigns LOW, MODERATE, HIGH, and AVOID tiers appropriately", () => {
    // LOW: safeMaxSizeUsd > 2500 AND vol < 1.5% AND smallest |dev| <= 1.0%
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 5_000, deviationPct: 0.4 }], 1_000_000, 1.5, 0.8),
    ).toEqual({ safeMaxSizeUsd: 5_000, riskTier: "LOW" });

    // MODERATE: safeMaxSizeUsd <= 2500
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 1_500, deviationPct: 0.4 }], 100_000, 1.5, 0.5),
    ).toEqual({ safeMaxSizeUsd: 1_500, riskTier: "MODERATE" });

    // HIGH: realizedVolatilityPct >= 4.0% even if safeMaxSizeUsd > 2500
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 5_000, deviationPct: 0.4 }], 1_000_000, 1.5, 4.2),
    ).toEqual({ safeMaxSizeUsd: 5_000, riskTier: "HIGH" });

    // HIGH: safeMaxSizeUsd <= 500
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 500, deviationPct: 0.4 }], 100_000, 1.5, 0.2),
    ).toEqual({ safeMaxSizeUsd: 500, riskTier: "HIGH" });

    expect(recommendSafeMaxSizeUsd([], 100_000)).toEqual({
      safeMaxSizeUsd: 0,
      riskTier: "AVOID",
    });
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 500, impactPct: 0.2 }], 0),
    ).toEqual({ safeMaxSizeUsd: 0, riskTier: "AVOID" });
    expect(
      recommendSafeMaxSizeUsd([{ sizeUsd: 500, impactPct: null }], 100_000),
    ).toEqual({ safeMaxSizeUsd: 0, riskTier: "AVOID" });
  });
});
