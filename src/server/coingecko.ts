import dotenv from "dotenv";
import path from "node:path";
import type { OhlcvCandle } from "../lib/riskMath.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const COINGECKO_BASE_URL = "https://pro-api.coingecko.com/api/v3";

export interface MegafilterParams {
  page?: number;
  sort?: "h24_volume_usd_desc" | "m5_trending";
  reserveInUsdMin?: number;
  reserveInUsdMax?: number;
  h24VolumeUsdMin?: number;
  quoteTokenPreset?: string;
  checks?: string | null;
}

export interface CoinGeckoResource {
  id: string;
  type: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { id?: string; type?: string } }>;
}

export interface MegafilterResponse {
  data: CoinGeckoResource[];
  included?: CoinGeckoResource[];
}

export interface ParsedPool {
  poolAddress: string;
  poolName: string;
  baseTokenAddress: string;
  symbol: string;
  decimals: number | null;
  reserveInUsd: number;
  volume24hUsd: number;
  baseTokenPriceUsd: number;
  dexName: string;
}

export interface OhlcvResponse {
  data: {
    id: string;
    type: string;
    attributes: {
      ohlcv_list: OhlcvCandle[];
    };
  };
}

function getCoinGeckoApiKey(): string {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    throw new Error("Missing COINGECKO_API_KEY in environment");
  }
  return key;
}

export function stripSolanaPrefix(value: string): string {
  return value.startsWith("solana_") ? value.slice("solana_".length) : value;
}

export async function fetchMegafilterPools(
  params: MegafilterParams = {},
  fetchImpl: typeof fetch = fetch,
): Promise<MegafilterResponse> {
  const apiKey = getCoinGeckoApiKey();
  const url = new URL(`${COINGECKO_BASE_URL}/onchain/pools/megafilter`);

  url.searchParams.set("page", String(params.page ?? 1));
  url.searchParams.set("networks", "solana");
  url.searchParams.set("include", "base_token,quote_token,dex");
  url.searchParams.set("sort", params.sort ?? "h24_volume_usd_desc");
  if (params.checks !== null) {
    url.searchParams.set("checks", params.checks ?? "good_gt_score,on_coingecko");
  }

  if (params.reserveInUsdMin !== undefined) {
    url.searchParams.set("reserve_in_usd_min", String(params.reserveInUsdMin));
  }
  if (params.reserveInUsdMax !== undefined) {
    url.searchParams.set("reserve_in_usd_max", String(params.reserveInUsdMax));
  }
  if (params.h24VolumeUsdMin !== undefined) {
    url.searchParams.set("h24_volume_usd_min", String(params.h24VolumeUsdMin));
  }
  if (params.quoteTokenPreset) {
    url.searchParams.set("quote_token_preset", params.quoteTokenPreset);
  }

  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-cg-pro-api-key": apiKey,
    },
  });

  if (!response.ok) {
    throw new Error(`CoinGecko megafilter request failed with status ${response.status}`);
  }

  return (await response.json()) as MegafilterResponse;
}

export async function fetchSolanaTokenDecimals(
  tokenAddress: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  const cleanAddress = stripSolanaPrefix(tokenAddress);
  if (!cleanAddress) {
    return null;
  }

  const apiKey = getCoinGeckoApiKey();
  const url = `${COINGECKO_BASE_URL}/onchain/networks/solana/tokens/${encodeURIComponent(cleanAddress)}`;

  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-cg-pro-api-key": apiKey,
    },
  });

  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    data?: { attributes?: { decimals?: number | string } };
  };
  const rawDecimals = payload?.data?.attributes?.decimals;
  const parsed = Number(rawDecimals);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseMegafilterPools(response: MegafilterResponse): ParsedPool[] {
  const includedMap = new Map<string, CoinGeckoResource>();
  for (const item of response.included ?? []) {
    if (item?.id) {
      includedMap.set(item.id, item);
    }
  }

  const pools: ParsedPool[] = [];
  for (const item of response.data ?? []) {
    const attrs = item.attributes ?? {};
    const rawPoolAddr = String(attrs.address ?? item.id ?? "");
    const poolAddress = stripSolanaPrefix(rawPoolAddr);
    const poolName = String(attrs.name ?? poolAddress);

    const baseTokenId = item.relationships?.base_token?.data?.id ?? "";
    const baseToken = includedMap.get(baseTokenId);
    const baseAttrs = baseToken?.attributes ?? {};

    const rawBaseAddr = String(baseAttrs.address ?? baseTokenId ?? "");
    const baseTokenAddress = stripSolanaPrefix(rawBaseAddr);

    const symbol = String(baseAttrs.symbol ?? poolName.split("/")[0]?.trim() ?? "UNKNOWN");
    const rawDecimals = baseAttrs.decimals;
    const decimalsNum = rawDecimals !== undefined && rawDecimals !== null ? Number(rawDecimals) : NaN;
    const decimals = Number.isInteger(decimalsNum) && decimalsNum >= 0 ? decimalsNum : null;

    const reserveInUsd = Number(attrs.reserve_in_usd ?? 0);
    const volumeUsdObj = attrs.volume_usd as { h24?: string | number } | undefined;
    const volume24hUsd = Number(volumeUsdObj?.h24 ?? 0);
    const baseTokenPriceUsd = Number(attrs.base_token_price_usd ?? 0);

    const dexId = item.relationships?.dex?.data?.id ?? "";
    const dexResource = includedMap.get(dexId);
    const dexName = String(dexResource?.attributes?.name ?? (dexId || "Solana DEX"));

    if (!poolAddress || !baseTokenAddress) {
      continue;
    }

    pools.push({
      poolAddress,
      poolName,
      baseTokenAddress,
      symbol,
      decimals,
      reserveInUsd: Number.isFinite(reserveInUsd) ? reserveInUsd : 0,
      volume24hUsd: Number.isFinite(volume24hUsd) ? volume24hUsd : 0,
      baseTokenPriceUsd: Number.isFinite(baseTokenPriceUsd) ? baseTokenPriceUsd : 0,
      dexName,
    });
  }

  return pools;
}

export async function resolvePoolDecimals(
  pool: ParsedPool,
  fetchImpl: typeof fetch = fetch,
): Promise<ParsedPool> {
  if (pool.decimals !== null) {
    return pool;
  }
  const decimals = await fetchSolanaTokenDecimals(pool.baseTokenAddress, fetchImpl);
  return { ...pool, decimals };
}

export async function fetchPoolOhlcvMinute(
  poolAddress: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OhlcvCandle[]> {
  const cleanPool = stripSolanaPrefix(poolAddress);
  if (!cleanPool) {
    throw new Error("poolAddress is required");
  }

  const apiKey = getCoinGeckoApiKey();
  const url = new URL(
    `${COINGECKO_BASE_URL}/onchain/networks/solana/pools/${encodeURIComponent(cleanPool)}/ohlcv/minute`,
  );
  url.searchParams.set("aggregate", "5");
  url.searchParams.set("limit", "60");
  url.searchParams.set("currency", "usd");

  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-cg-pro-api-key": apiKey,
    },
  });

  if (!response.ok) {
    throw new Error(`CoinGecko OHLCV request failed with status ${response.status}`);
  }

  const payload = (await response.json()) as OhlcvResponse;
  return payload?.data?.attributes?.ohlcv_list ?? [];
}

const XSTOCK_SYMBOLS = [
  "TSLAX",
  "NVDAX",
  "AAPLX",
  "SPYX",
  "MSTRX",
  "BRK.BX",
  "AMZNX",
  "GOOGLX",
  "METAX",
  "QQQX",
];

const ALLOWED_XSTOCK_QUOTES = new Set(["USDC", "USDT", "SOL", "WSOL"]);

export async function searchSolanaPools(
  query: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MegafilterResponse> {
  const apiKey = getCoinGeckoApiKey();
  const url = new URL(`${COINGECKO_BASE_URL}/onchain/search/pools`);
  url.searchParams.set("query", query);
  url.searchParams.set("network", "solana");
  url.searchParams.set("include", "base_token,quote_token,dex");

  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-cg-pro-api-key": apiKey,
    },
  });

  if (!response.ok) {
    throw new Error(`CoinGecko search pools request failed with status ${response.status}`);
  }

  return (await response.json()) as MegafilterResponse;
}

export async function fetchXStocksPools(
  fetchImpl: typeof fetch = fetch,
): Promise<ParsedPool[]> {
  const queries = ["TSLAx", "NVDAx", "AAPLx", "SPYx", "MSTRx", "BRK.Bx", "AMZNx", "GOOGLx", "METAx", "QQQx"];
  const results = await Promise.allSettled(
    queries.map((q) => searchSolanaPools(q, fetchImpl)),
  );

  const byBaseMint = new Map<string, ParsedPool>();

  for (const res of results) {
    if (res.status !== "fulfilled") continue;
    const parsed = parseMegafilterPools(res.value);
    for (const pool of parsed) {
      const upperBase = pool.symbol.toUpperCase();
      if (!XSTOCK_SYMBOLS.includes(upperBase)) continue;

      const pairParts = pool.poolName.split("/").map((s) => s.trim().toUpperCase());
      const quoteSym = pairParts[1]?.split(/\s+/)[0] ?? "";
      if (quoteSym && !ALLOWED_XSTOCK_QUOTES.has(quoteSym)) continue;

      const existing = byBaseMint.get(pool.baseTokenAddress);
      if (!existing || pool.reserveInUsd > existing.reserveInUsd) {
        byBaseMint.set(pool.baseTokenAddress, pool);
      }
    }
  }

  return Array.from(byBaseMint.values()).sort(
    (a, b) => b.volume24hUsd - a.volume24hUsd,
  );
}
