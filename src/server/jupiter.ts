import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const JUPITER_BASE_URL = "https://api.jup.ag/swap/v2";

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

function getJupiterApiKey(): string {
  const key = process.env.JUPITER_API_KEY;
  if (!key) {
    throw new Error("Missing JUPITER_API_KEY in environment");
  }
  return key;
}

export async function fetchJupiterOrder(
  params: JupiterOrderParams,
  fetchImpl: typeof fetch = fetch,
): Promise<JupiterOrderResponse> {
  const apiKey = getJupiterApiKey();
  const url = new URL(`${JUPITER_BASE_URL}/order`);
  url.searchParams.set("inputMint", params.inputMint);
  url.searchParams.set("outputMint", params.outputMint);
  url.searchParams.set("amount", String(params.amount));

  if (params.taker) {
    url.searchParams.set("taker", params.taker);
  }

  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-api-key": apiKey,
    },
  });

  if (!response.ok) {
    throw new Error(`Jupiter order request failed with status ${response.status}`);
  }

  return (await response.json()) as JupiterOrderResponse;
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
