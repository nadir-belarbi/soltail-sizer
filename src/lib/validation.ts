export const MIN_USD_AMOUNT = 1;
export const MAX_USD_AMOUNT = 10_000_000;

const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DECIMAL_NUMBER_REGEX = /^\d+(?:\.\d+)?$/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/**
 * Validates a USD order size: must be finite, between $1 and $10,000,000,
 * and have at most 2 decimal places.
 */
export function validateUsdAmount(raw: unknown): ValidationResult<number> {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { ok: false, error: "Amount must be a finite number." };
    }
    if (raw < MIN_USD_AMOUNT || raw > MAX_USD_AMOUNT) {
      return {
        ok: false,
        error: `Amount must be between $${MIN_USD_AMOUNT.toLocaleString("en-US")} and $${MAX_USD_AMOUNT.toLocaleString("en-US")}.`,
      };
    }
    // Check max 2 decimal places safely
    const rounded = Math.round(raw * 100);
    if (Math.abs(raw * 100 - rounded) > 1e-6) {
      return { ok: false, error: "Amount can have at most 2 decimal places." };
    }
    return { ok: true, value: rounded / 100 };
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: "Please enter a USD amount." };
    }
    if (!DECIMAL_NUMBER_REGEX.test(trimmed)) {
      return {
        ok: false,
        error: `Amount must be a positive number between $${MIN_USD_AMOUNT} and $${MAX_USD_AMOUNT.toLocaleString("en-US")}.`,
      };
    }
    const dotIndex = trimmed.indexOf(".");
    if (dotIndex !== -1 && trimmed.length - dotIndex - 1 > 2) {
      return { ok: false, error: "Amount can have at most 2 decimal places." };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < MIN_USD_AMOUNT || num > MAX_USD_AMOUNT) {
      return {
        ok: false,
        error: `Amount must be between $${MIN_USD_AMOUNT.toLocaleString("en-US")} and $${MAX_USD_AMOUNT.toLocaleString("en-US")}.`,
      };
    }
    return { ok: true, value: Math.round(num * 100) / 100 };
  }

  return { ok: false, error: "Amount must be a valid number." };
}

/**
 * Parses a comma-separated list of USD sizes, validates every entry,
 * deduplicates, and sorts ascending.
 */
export function parseAndValidateSizes(rawSizes: unknown): ValidationResult<number[]> {
  if (typeof rawSizes !== "string" || !rawSizes.trim()) {
    return { ok: false, error: "At least one USD size is required." };
  }

  const parts = rawSizes.split(",").map((p) => p.trim());
  if (parts.length === 0 || parts.length > 20) {
    return { ok: false, error: "Provide between 1 and 20 order sizes." };
  }

  const unique = new Set<number>();
  for (const part of parts) {
    const check = validateUsdAmount(part);
    if (!check.ok) {
      return { ok: false, error: `Invalid size "${part}": ${check.error}` };
    }
    unique.add(check.value);
  }

  return { ok: true, value: Array.from(unique).sort((a, b) => a - b) };
}

export function isValidSolanaAddress(value: unknown): value is string {
  return typeof value === "string" && BASE58_REGEX.test(value.trim());
}

export function buildAnalyzeCacheKey(params: {
  poolAddress: string;
  baseMint: string;
  reserveUsd: number;
  referencePriceUsd?: number;
  sizes: readonly number[];
}): string {
  const normalizedReserve = Math.round(params.reserveUsd * 100) / 100;
  const normalizedPrice = Number.isFinite(params.referencePriceUsd)
    ? Number(params.referencePriceUsd).toPrecision(8)
    : "0";
  return `${params.poolAddress}:${params.baseMint}:${normalizedReserve}:${normalizedPrice}:${params.sizes.join(",")}`;
}
