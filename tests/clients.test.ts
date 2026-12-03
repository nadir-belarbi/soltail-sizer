import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMegafilterPools, fetchPoolOhlcvMinute } from "../src/server/coingecko.js";
import {
  buildOrderWithTaker,
  executeJupiterOrder,
  fetchJupiterOrder,
  JupiterOrderError,
  JupiterRateLimitError,
} from "../src/server/jupiter.js";

describe("CoinGecko Pro Onchain client", () => {
  beforeEach(() => {
    process.env.COINGECKO_API_KEY = "test-cg-key";
  });

  afterEach(() => {
    delete process.env.COINGECKO_API_KEY;
    vi.restoreAllMocks();
  });

  it("calls /onchain/pools/megafilter with exact Solana params and x-cg-pro-api-key header", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "pool-1" }] }),
    } as Response);

    const result = await fetchMegafilterPools(
      {
        page: 1,
        sort: "m5_trending",
        reserveInUsdMin: 10000,
        h24VolumeUsdMin: 5000,
        quoteTokenPreset: "rwa_stock",
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(result.data).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    const parsed = new URL(calledUrl as string);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://pro-api.coingecko.com/api/v3/onchain/pools/megafilter",
    );
    expect(parsed.searchParams.get("page")).toBe("1");
    expect(parsed.searchParams.get("networks")).toBe("solana");
    expect(parsed.searchParams.get("include")).toBe("base_token,quote_token,dex");
    expect(parsed.searchParams.get("sort")).toBe("m5_trending");
    expect(parsed.searchParams.get("checks")).toBe("good_gt_score,on_coingecko");
    expect(parsed.searchParams.get("checks")).not.toContain("no_honeypot");
    expect(parsed.searchParams.get("reserve_in_usd_min")).toBe("10000");
    expect(parsed.searchParams.get("h24_volume_usd_min")).toBe("5000");
    expect(parsed.searchParams.get("quote_token_preset")).toBe("rwa_stock");

    expect((calledInit as RequestInit).headers).toMatchObject({
      "x-cg-pro-api-key": "test-cg-key",
    });
  });

  it("calls /onchain/networks/solana/pools/{pool_address}/ohlcv/minute with aggregate=5&limit=60&currency=usd", async () => {
    const mockCandles = [[1700000000, 1, 1.1, 0.9, 1.05, 5000]];
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          id: "solana_pool123",
          type: "ohlcv",
          attributes: { ohlcv_list: mockCandles },
        },
      }),
    } as Response);

    const candles = await fetchPoolOhlcvMinute(
      "PoolAddr123",
      mockFetch as unknown as typeof fetch,
    );

    expect(candles).toEqual(mockCandles);
    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    const parsed = new URL(calledUrl as string);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/PoolAddr123/ohlcv/minute",
    );
    expect(parsed.searchParams.get("aggregate")).toBe("5");
    expect(parsed.searchParams.get("limit")).toBe("60");
    expect(parsed.searchParams.get("currency")).toBe("usd");
    expect((calledInit as RequestInit).headers).toMatchObject({
      "x-cg-pro-api-key": "test-cg-key",
    });
  });
});

describe("Jupiter Swap v2 client", () => {
  beforeEach(() => {
    process.env.JUPITER_API_KEY = "test-jup-key";
  });

  afterEach(() => {
    delete process.env.JUPITER_API_KEY;
    vi.restoreAllMocks();
  });

  it("calls /swap/v2/order with x-api-key and omits taker for indicative quotes", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        inAmount: "1000000",
        outAmount: "50000000",
        router: "iris",
        feeBps: 10,
        transaction: null,
      }),
    } as Response);

    const quote = await fetchJupiterOrder(
      {
        inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        outputMint: "So11111111111111111111111111111111111111112",
        amount: "1000000",
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(quote.transaction).toBeNull();
    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    const parsed = new URL(calledUrl as string);
    expect(parsed.origin + parsed.pathname).toBe("https://api.jup.ag/swap/v2/order");
    expect(parsed.searchParams.get("inputMint")).toBe(
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    );
    expect(parsed.searchParams.get("outputMint")).toBe(
      "So11111111111111111111111111111111111111112",
    );
    expect(parsed.searchParams.get("amount")).toBe("1000000");
    expect(parsed.searchParams.has("taker")).toBe(false);
    expect((calledInit as RequestInit).headers).toMatchObject({
      "x-api-key": "test-jup-key",
    });
  });

  it("calls /swap/v2/execute with signedTransaction and requestId", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "Success",
        signature: "5sig123",
        slot: "123456",
      }),
    } as Response);

    const res = await executeJupiterOrder(
      { signedTransaction: "base64tx", requestId: "req-1" },
      mockFetch as unknown as typeof fetch,
    );

    expect(res.status).toBe("Success");
    const [calledUrl, calledInit] = mockFetch.mock.calls[0];
    expect(calledUrl).toBe("https://api.jup.ag/swap/v2/execute");
    expect((calledInit as RequestInit).method).toBe("POST");
    expect((calledInit as RequestInit).headers).toMatchObject({
      "x-api-key": "test-jup-key",
      "content-type": "application/json",
    });
    expect(JSON.parse((calledInit as RequestInit).body as string)).toEqual({
      signedTransaction: "base64tx",
      requestId: "req-1",
    });
  });

  it("throws JupiterOrderError with errorCode when /swap/v2/order returns empty transaction", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        inAmount: "1000000",
        outAmount: "50000000",
        router: "iris",
        transaction: "",
        errorCode: 1,
        errorMessage: "Insufficient funds",
      }),
    } as Response);

    await expect(
      buildOrderWithTaker(
        {
          inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          outputMint: "So11111111111111111111111111111111111111112",
          amount: 1000000,
          taker: "11111111111111111111111111111111",
        },
        mockFetch as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      name: "JupiterOrderError",
      message: "Insufficient funds",
      errorCode: 1,
      router: "iris",
    });
    expect(JupiterOrderError).toBeDefined();
  });

  it("retries HTTP 429 on /swap/v2/order and succeeds when subsequent attempt returns 200", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers(),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          inAmount: "1000000",
          outAmount: "50000000",
          router: "iris",
          transaction: null,
        }),
      } as Response);

    const quote = await fetchJupiterOrder(
      {
        inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        outputMint: "So11111111111111111111111111111111111111112",
        amount: "1000000",
      },
      mockFetch as unknown as typeof fetch,
      { minIntervalMs: 0, retryDelayMs: 1 },
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(quote.router).toBe("iris");
  });

  it("throws JupiterRateLimitError after exhausting 429 retries", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers(),
    } as Response);

    await expect(
      fetchJupiterOrder(
        {
          inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          outputMint: "So11111111111111111111111111111111111111112",
          amount: "1000000",
        },
        mockFetch as unknown as typeof fetch,
        { minIntervalMs: 0, retryDelayMs: 1 },
      ),
    ).rejects.toBeInstanceOf(JupiterRateLimitError);

    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
