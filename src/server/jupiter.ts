import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const JUPITER_BASE_URL = "https://api.jup.ag/swap/v2";
const DEFAULT_MIN_INTERVAL_MS = 1050;
const DEFAULT_RETRY_DELAY_MS = 1100;
const MAX_RETRIES = 2;

export interface JupiterOrderParams {
  inputMint: string;
  outputMint: string;
  amount: string | number;
  taker?: string;
}

export interface JupiterOrderResponse {
  inAmount: string;
  outAmount: string;
  router?: string;
  feeBps?: number;
  gasless?: boolean;
  priceImpactPct?: string | number;
  transaction: string | null;
  requestId?: string;
  errorCode?: number | string;
  errorMessage?: string;
}

export interface JupiterExecuteParams {
  signedTransaction: string;
  requestId: string;
}

export interface JupiterExecuteResponse {
  status: "Success" | "Failed";
  signature?: string;
  slot?: string;
  error?: string;
  code?: number | string;
}

export interface JupiterClientOptions {
  minIntervalMs?: number;
  retryDelayMs?: number;
}

export class JupiterOrderError extends Error {
  errorCode?: number | string;
  router?: string;

  constructor(message: string, errorCode?: number | string, router?: string) {
    super(message);
    this.name = "JupiterOrderError";
    this.errorCode = errorCode;
    this.router = router;
  }
}

export class JupiterRateLimitError extends Error {
  status = 429;

  constructor(message = "Jupiter API rate limit exceeded (HTTP 429)") {
    super(message);
    this.name = "JupiterRateLimitError";
  }
}

function getJupiterApiKey(): string {
  const key = process.env.JUPITER_API_KEY;
  if (!key) {
    throw new Error("Missing JUPITER_API_KEY in environment");
  }
  return key;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Lightweight global request pacer for live Jupiter calls (1 RPS free tier)
let pacerChain: Promise<void> = Promise.resolve();
let lastRequestAt = 0;

async function schedulePaced<T>(
  minIntervalMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (minIntervalMs <= 0) {
    return fn();
  }

  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = pacerChain;
  pacerChain = next;

  await prev;
  try {
    const elapsed = Date.now() - lastRequestAt;
    if (lastRequestAt > 0 && elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }
    lastRequestAt = Date.now();
    return await fn();
  } finally {
    release();
  }
}

function getRetryDelayMs(response: Response, fallbackMs: number): number {
  const resetHeader = response.headers?.get?.("x-ratelimit-reset");
  if (resetHeader) {
    const resetVal = Number(resetHeader);
    if (Number.isFinite(resetVal) && resetVal > 0) {
      // Handle either delta seconds or unix epoch seconds
      const nowSec = Math.floor(Date.now() / 1000);
      const deltaMs =
        resetVal > 1_000_000_000
          ? Math.max(0, (resetVal - nowSec) * 1000)
          : resetVal * 1000;
      if (deltaMs > 0 && deltaMs <= 10_000) {
        return deltaMs + 100;
      }
    }
  }
  return fallbackMs;
}

export async function fetchJupiterOrder(
  params: JupiterOrderParams,
  fetchImpl: typeof fetch = fetch,
  options: JupiterClientOptions = {},
): Promise<JupiterOrderResponse> {
  const apiKey = getJupiterApiKey();
  const url = new URL(`${JUPITER_BASE_URL}/order`);
  url.searchParams.set("inputMint", params.inputMint);
  url.searchParams.set("outputMint", params.outputMint);
  url.searchParams.set("amount", String(params.amount));

  if (params.taker) {
    url.searchParams.set("taker", params.taker);
  }

  const minIntervalMs =
    options.minIntervalMs ?? (fetchImpl === fetch ? DEFAULT_MIN_INTERVAL_MS : 0);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await schedulePaced(minIntervalMs, () =>
      fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          accept: "application/json",
          "x-api-key": apiKey,
        },
      }),
    );

    if (response.status === 429) {
      if (attempt < MAX_RETRIES) {
        await sleep(getRetryDelayMs(response, retryDelayMs));
        continue;
      }
      throw new JupiterRateLimitError();
    }

    if (!response.ok) {
      throw new Error(`Jupiter order request failed with status ${response.status}`);
    }

    return (await response.json()) as JupiterOrderResponse;
  }

  throw new JupiterRateLimitError();
}

export async function executeJupiterOrder(
  params: JupiterExecuteParams,
  fetchImpl: typeof fetch = fetch,
): Promise<JupiterExecuteResponse> {
  const apiKey = getJupiterApiKey();
  const url = `${JUPITER_BASE_URL}/execute`;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      signedTransaction: params.signedTransaction,
      requestId: params.requestId,
    }),
  });

  if (!response.ok) {
    throw new Error(`Jupiter execute request failed with status ${response.status}`);
  }

  return (await response.json()) as JupiterExecuteResponse;
}

export async function buildOrderWithTaker(
  params: {
    inputMint: string;
    outputMint: string;
    amount: string | number;
    taker: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<JupiterOrderResponse> {
  const order = await fetchJupiterOrder(params, fetchImpl);
  if (!order.transaction || order.transaction.trim() === "") {
    throw new JupiterOrderError(
      order.errorMessage ?? "Jupiter returned an empty transaction",
      order.errorCode,
      order.router,
    );
  }
  return order;
}

export async function executeSignedOrder(
  params: JupiterExecuteParams,
  fetchImpl: typeof fetch = fetch,
): Promise<JupiterExecuteResponse> {
  return executeJupiterOrder(params, fetchImpl);
}
