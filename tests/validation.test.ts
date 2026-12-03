import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import type { Request, Response } from "express";
import { describe, expect, it } from "vitest";
import {
  buildAnalyzeCacheKey,
  isValidSolanaAddress,
  parseAndValidateSizes,
  validateUsdAmount,
} from "../src/lib/validation.js";
import { createApp } from "../src/server/app.js";

function invokeApp(
  app: ReturnType<typeof createApp>,
  method: string,
  url: string,
  rawBody?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    const req = new IncomingMessage(socket as unknown as Socket);
    req.method = method;
    req.url = url;
    req.headers =
      rawBody !== undefined
        ? {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(rawBody)),
          }
        : {};

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as ServerResponse["write"];

    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const result = (origEnd as (...args: unknown[]) => ServerResponse)(chunk, ...rest);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve({
          status: res.statusCode,
          body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
      } catch {
        resolve({ status: res.statusCode, body: { raw: text } });
      }
      return result;
    }) as ServerResponse["end"];

    app(req as unknown as Request, res as unknown as Response, (err?: unknown) => {
      if (err) reject(err);
    });

    if (rawBody !== undefined) {
      req.push(Buffer.from(rawBody, "utf8"));
    }
    req.push(null);
  });
}

describe("validateUsdAmount", () => {
  it("accepts valid amounts between $1 and $10,000,000 with <= 2 decimals", () => {
    expect(validateUsdAmount(1)).toEqual({ ok: true, value: 1 });
    expect(validateUsdAmount("750")).toEqual({ ok: true, value: 750 });
    expect(validateUsdAmount("1234.56")).toEqual({ ok: true, value: 1234.56 });
    expect(validateUsdAmount(10_000_000)).toEqual({ ok: true, value: 10_000_000 });
  });

  it("rejects empty, zero, negative, non-numeric, excessive decimals, and out-of-range inputs", () => {
    expect(validateUsdAmount("").ok).toBe(false);
    expect(validateUsdAmount("   ").ok).toBe(false);
    expect(validateUsdAmount("0").ok).toBe(false);
    expect(validateUsdAmount(0).ok).toBe(false);
    expect(validateUsdAmount("-50").ok).toBe(false);
    expect(validateUsdAmount(-5).ok).toBe(false);
    expect(validateUsdAmount("abc").ok).toBe(false);
    expect(validateUsdAmount("10.123").ok).toBe(false);
    expect(validateUsdAmount("9999999999999999").ok).toBe(false);
    expect(validateUsdAmount(Number.NaN).ok).toBe(false);
    expect(validateUsdAmount(Number.POSITIVE_INFINITY).ok).toBe(false);
  });
});

describe("parseAndValidateSizes", () => {
  it("sorts and deduplicates valid sizes", () => {
    expect(parseAndValidateSizes("25000, 100, 750, 1000, 750")).toEqual({
      ok: true,
      value: [100, 750, 1000, 25000],
    });
  });

  it("rejects lists containing any invalid size", () => {
    expect(parseAndValidateSizes("100,abc").ok).toBe(false);
    expect(parseAndValidateSizes("100,-10").ok).toBe(false);
    expect(parseAndValidateSizes("100,999999999999").ok).toBe(false);
    expect(parseAndValidateSizes("").ok).toBe(false);
  });
});

describe("buildAnalyzeCacheKey", () => {
  it("isolates pools sharing the same baseMint by poolAddress and reserveUsd", () => {
    const key1 = buildAnalyzeCacheKey({
      poolAddress: "7a8xxA1111111111111111111111111111111111111",
      baseMint: "So11111111111111111111111111111111111111112",
      reserveUsd: 939569.123,
      referencePriceUsd: 0.054,
      sizes: [100, 1000],
    });
    const key2 = buildAnalyzeCacheKey({
      poolAddress: "9b9yyB2222222222222222222222222222222222222",
      baseMint: "So11111111111111111111111111111111111111112",
      reserveUsd: 520018.456,
      referencePriceUsd: 0.054,
      sizes: [100, 1000],
    });
    const key3 = buildAnalyzeCacheKey({
      poolAddress: "7a8xxA1111111111111111111111111111111111111",
      baseMint: "So11111111111111111111111111111111111111112",
      reserveUsd: 1200000,
      referencePriceUsd: 0.054,
      sizes: [100, 1000],
    });

    expect(key1).not.toBe(key2);
    expect(key1).not.toBe(key3);
  });
});

describe("isValidSolanaAddress", () => {
  it("validates base58 Solana public keys", () => {
    expect(isValidSolanaAddress("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toBe(true);
    expect(isValidSolanaAddress("not_a_mint")).toBe(false);
    expect(isValidSolanaAddress("")).toBe(false);
  });
});

describe("Express API malformed payload handling", () => {
  const app = createApp();
  const validMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const validOut = "So11111111111111111111111111111111111111112";

  it("returns 400 JSON for invalid /api/pools category", async () => {
    const res = await invokeApp(app, "GET", "/api/pools?category=invalid");
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it("returns 400 JSON for malformed /api/analyze requests", async () => {
    const r1 = await invokeApp(app, "GET", "/api/analyze");
    expect(r1.status).toBe(400);

    const r2 = await invokeApp(
      app,
      "GET",
      `/api/analyze?poolAddress=${validOut}&baseMint=${validMint}&reserveUsd=0`,
    );
    expect(r2.status).toBe(400);

    const r3 = await invokeApp(
      app,
      "GET",
      `/api/analyze?poolAddress=${validOut}&baseMint=${validMint}&reserveUsd=50000&sizes=abc,-10,999999999999`,
    );
    expect(r3.status).toBe(400);
  });

  it("returns 400 JSON for malformed /api/order and /api/execute payloads", async () => {
    const cases: Array<[string, unknown]> = [
      ["/api/order", { inputMint: validMint, outputMint: validOut, amountUsd: 10 }],
      ["/api/order", { inputMint: validMint, outputMint: validOut, amountUsd: -5, taker: validMint }],
      ["/api/order", { inputMint: validMint, outputMint: validOut, amountUsd: 999999999, taker: validMint }],
      ["/api/order", { inputMint: "bad_mint", outputMint: validOut, amountUsd: 10, taker: validMint }],
      ["/api/execute", { signedTransaction: "abc" }],
      ["/api/execute", { requestId: "req-1" }],
    ];

    for (const [url, payload] of cases) {
      const res = await invokeApp(app, "POST", url, JSON.stringify(payload));
      expect(res.status).toBe(400);
      expect(res.body.error).toBeTruthy();
    }

    const badJson = await invokeApp(app, "POST", "/api/order", "{bad_json");
    expect(badJson.status).toBe(400);
  });
});
