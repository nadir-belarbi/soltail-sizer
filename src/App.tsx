import { useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { VersionedTransaction } from "@solana/web3.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { RiskTier } from "./lib/riskMath.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

interface PoolItem {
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

interface LadderRow {
  sizeUsd: number;
  effectiveExecutionPriceUsd: number | null;
  deviationPct: number | null;
  poolImpactRatioPct: number;
  impactPct: number | null;
  router: string;
  status: "PASS" | "CAUTION" | "AVOID";
  error: string | null;
}

interface AnalysisResult {
  poolAddress: string;
  baseMint: string;
  baseDecimals: number;
  referencePriceUsd: number;
  reserveUsd: number;
  volatilityPct: number;
  safeMaxSizeUsd: number;
  riskTier: RiskTier;
  closes: number[];
  ladder: LadderRow[];
}

const DEFAULT_SIZES = [100, 500, 2500, 10000, 25000];

function formatUsd(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  if (value > 0 && value < 0.01) {
    return `$${value.toFixed(6)}`;
  }
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatCompactUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0";
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

function riskTierBadgeClass(tier: RiskTier): string {
  switch (tier) {
    case "LOW":
      return "bg-emerald-500/15 text-emerald-400 border-emerald-500/40";
    case "MODERATE":
      return "bg-amber-500/15 text-amber-300 border-amber-500/40";
    case "HIGH":
      return "bg-orange-500/15 text-orange-400 border-orange-500/40";
    case "AVOID":
      return "bg-rose-500/15 text-rose-400 border-rose-500/40";
  }
}

function statusBadgeClass(status: LadderRow["status"]): string {
  switch (status) {
    case "PASS":
      return "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
    case "CAUTION":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "AVOID":
      return "bg-rose-500/15 text-rose-400 border-rose-500/30";
  }
}

function OhlcvSparkline({ closes }: { closes: number[] }) {
  if (closes.length < 2) {
    return (
      <div className="flex h-36 items-center justify-center rounded-lg border border-slate-800 bg-slate-900/50 text-xs text-slate-500">
        Insufficient 5m OHLCV data for sparkline
      </div>
    );
  }

  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const range = max - min || 1;
  const width = 640;
  const height = 120;
  const pad = 8;

  const points = closes
    .map((price, idx) => {
      const x = pad + (idx / (closes.length - 1)) * (width - pad * 2);
      const y = height - pad - ((price - min) / range) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const isUp = closes[closes.length - 1] >= closes[0];
  const strokeColor = isUp ? "#34d399" : "#fb7185";

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-2 flex items-center justify-between text-xs text-slate-400">
        <span>5m OHLCV Close History ({closes.length} candles)</span>
        <div className="flex gap-4 tabular-nums">
          <span>Min: {formatUsd(min, 4)}</span>
          <span>Max: {formatUsd(max, 4)}</span>
        </div>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-28 w-full overflow-visible"
        preserveAspectRatio="none"
      >
        <polyline
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.2"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={points}
        />
      </svg>
    </div>
  );
}

export default function App() {
  const { publicKey, signTransaction } = useWallet();

  const [category, setCategory] = useState<"xstocks" | "longtail">("xstocks");
  const [pools, setPools] = useState<PoolItem[]>([]);
  const [poolsLoading, setPoolsLoading] = useState(false);
  const [poolsError, setPoolsError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const [selectedPool, setSelectedPool] = useState<PoolItem | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [customSizeInput, setCustomSizeInput] = useState("");

  const [execSizeUsd, setExecSizeUsd] = useState<number>(5);
  const [riskConfirmed, setRiskConfirmed] = useState(false);
  const [execStatus, setExecStatus] = useState<string | null>(null);
  const [execError, setExecError] = useState<string | null>(null);
  const [txSignature, setTxSignature] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);

  const loadPools = useCallback(async (cat: "xstocks" | "longtail") => {
    setPoolsLoading(true);
    setPoolsError(null);
    try {
      const res = await fetch(`/api/pools?category=${cat}`);
      const data = (await res.json()) as { pools?: PoolItem[]; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const list = data.pools ?? [];
      setPools(list);
      if (list.length > 0) {
        setSelectedPool(list[0]);
      } else {
        setSelectedPool(null);
        setAnalysis(null);
      }
    } catch (err: unknown) {
      setPoolsError(err instanceof Error ? err.message : "Failed to load pools");
      setPools([]);
    } finally {
      setPoolsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPools(category);
  }, [category, loadPools]);

  const runAnalysis = useCallback(
    async (pool: PoolItem, customSize?: number) => {
      setAnalysisLoading(true);
      setAnalysisError(null);
      try {
        const sizeList =
          customSize && customSize > 0 && !DEFAULT_SIZES.includes(customSize)
            ? [...DEFAULT_SIZES, customSize].sort((a, b) => a - b)
            : DEFAULT_SIZES;

        const params = new URLSearchParams({
          poolAddress: pool.poolAddress,
          baseMint: pool.baseTokenAddress,
          referencePriceUsd: String(pool.baseTokenPriceUsd),
          reserveUsd: String(pool.reserveInUsd),
          sizes: sizeList.join(","),
        });
        if (pool.decimals !== null) {
          params.set("baseDecimals", String(pool.decimals));
        }

        const res = await fetch(`/api/analyze?${params.toString()}`);
        const data = (await res.json()) as AnalysisResult & { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }
        setAnalysis(data);
      } catch (err: unknown) {
        setAnalysisError(err instanceof Error ? err.message : "Analysis failed");
      } finally {
        setAnalysisLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (selectedPool) {
      void runAnalysis(selectedPool);
    }
  }, [selectedPool, runAnalysis]);

  const filteredPools = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return pools;
    return pools.filter(
      (p) =>
        p.poolName.toLowerCase().includes(q) ||
        p.symbol.toLowerCase().includes(q) ||
        p.dexName.toLowerCase().includes(q),
    );
  }, [pools, searchQuery]);

  const handleCustomSizeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Number(customSizeInput);
    if (selectedPool && Number.isFinite(parsed) && parsed > 0) {
      void runAnalysis(selectedPool, parsed);
    }
  };

  const exceedsSafeMax =
    analysis !== null &&
    (analysis.riskTier === "AVOID" || execSizeUsd > analysis.safeMaxSizeUsd);

  const handleExecuteSwap = async () => {
    if (!selectedPool || !publicKey || !signTransaction) return;
    if (execSizeUsd <= 0 || !Number.isFinite(execSizeUsd)) return;
    if (exceedsSafeMax && !riskConfirmed) return;

    setExecuting(true);
    setExecError(null);
    setTxSignature(null);
    setExecStatus("Building Jupiter Order");

    try {
      const orderRes = await fetch("/api/order", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inputMint: USDC_MINT,
          outputMint: selectedPool.baseTokenAddress,
          amountUsd: execSizeUsd,
          taker: publicKey.toBase58(),
        }),
      });

      const orderData = (await orderRes.json()) as {
        requestId?: string;
        transaction?: string;
        error?: string;
        errorCode?: number | string;
      };

      if (!orderRes.ok || !orderData.transaction || !orderData.requestId) {
        throw new Error(
          orderData.error ?? `Failed to build order (HTTP ${orderRes.status})`,
        );
      }

      setExecStatus("Waiting for Wallet Signature");
      const tx = VersionedTransaction.deserialize(
        base64ToUint8Array(orderData.transaction),
      );
      const signedTx = await signTransaction(tx);
      const signedBase64 = uint8ArrayToBase64(signedTx.serialize());

      setExecStatus("Landing Transaction");
      const execRes = await fetch("/api/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signedTransaction: signedBase64,
          requestId: orderData.requestId,
        }),
      });

      const execData = (await execRes.json()) as {
        status?: "Success" | "Failed";
        signature?: string;
        error?: string;
      };

      if (!execRes.ok || execData.status !== "Success" || !execData.signature) {
        throw new Error(execData.error ?? "Transaction execution failed");
      }

      setExecStatus("Confirmed");
      setTxSignature(execData.signature);
    } catch (err: unknown) {
      setExecStatus(null);
      setExecError(err instanceof Error ? err.message : "Execution failed");
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="border-b border-slate-800 bg-slate-900/80 px-6 py-3.5 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h1 className="text-lg font-bold tracking-tight text-white">
              SolTail Sizer
            </h1>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              Solana Mainnet
            </span>
          </div>
          <div className="flex items-center gap-3">
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="hidden text-xs font-medium text-slate-400 transition hover:text-emerald-400 sm:inline"
            >
              Data powered by CoinGecko API
            </a>
            <WalletMultiButton />
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto grid w-full max-w-7xl flex-1 grid-cols-1 gap-6 p-6 lg:grid-cols-12">
        {/* Left Panel: Pool Discovery */}
        <section className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/50 lg:col-span-4">
          <div className="border-b border-slate-800 p-3">
            <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-slate-950 p-1">
              <button
                type="button"
                onClick={() => setCategory("xstocks")}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                  category === "xstocks"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Tokenized Stocks (xStocks)
              </button>
              <button
                type="button"
                onClick={() => setCategory("longtail")}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                  category === "longtail"
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Long-Tail Solana
              </button>
            </div>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by symbol, pair, or DEX..."
              className="mt-2.5 w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div className="max-h-[640px] flex-1 divide-y divide-slate-800/70 overflow-y-auto">
            {poolsLoading && (
              <div className="p-6 text-center text-xs text-slate-400">
                Loading Solana pools...
              </div>
            )}
            {poolsError && (
              <div className="p-4 text-xs text-rose-400">{poolsError}</div>
            )}
            {!poolsLoading && !poolsError && filteredPools.length === 0 && (
              <div className="p-6 text-center text-xs text-slate-500">
                No pools match your filter.
              </div>
            )}
            {filteredPools.map((pool) => {
              const isSelected = selectedPool?.poolAddress === pool.poolAddress;
              return (
                <button
                  key={pool.poolAddress}
                  type="button"
                  onClick={() => setSelectedPool(pool)}
                  className={`flex w-full items-center justify-between px-4 py-3 text-left transition ${
                    isSelected
                      ? "bg-slate-800/80"
                      : "hover:bg-slate-800/40"
                  }`}
                >
                  <div className="min-w-0 pr-2">
                    <div className="truncate text-sm font-semibold text-white">
                      {pool.poolName}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-400">
                      {pool.dexName}
                    </div>
                  </div>
                  <div className="shrink-0 text-right tabular-nums">
                    <div className="text-xs font-medium text-slate-200">
                      Liq {formatCompactUsd(pool.reserveInUsd)}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-400">
                      24h {formatCompactUsd(pool.volume24hUsd)}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Right Panel: Execution & Risk Workbench */}
        <section className="flex flex-col gap-5 lg:col-span-8">
          {!selectedPool ? (
            <div className="flex h-64 items-center justify-center rounded-xl border border-slate-800 bg-slate-900/40 text-sm text-slate-400">
              Select a Solana pool from the left panel to analyze execution depth.
            </div>
          ) : (
            <>
              {/* Pool Title Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/50 px-5 py-3.5">
                <div>
                  <h2 className="text-base font-bold text-white">
                    {selectedPool.poolName}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {selectedPool.dexName} · Mint{" "}
                    <span className="font-mono text-slate-300">
                      {selectedPool.baseTokenAddress.slice(0, 6)}...
                      {selectedPool.baseTokenAddress.slice(-4)}
                    </span>
                  </p>
                </div>
                {analysis && (
                  <span
                    className={`rounded-md border px-3 py-1 text-xs font-bold tracking-wide ${riskTierBadgeClass(
                      analysis.riskTier,
                    )}`}
                  >
                    RISK: {analysis.riskTier}
                  </span>
                )}
              </div>

              {analysisError && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
                  {analysisError}
                </div>
              )}

              {/* KPI Cards */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
                  <div className="text-xs text-slate-400">CG Reference Price</div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {formatUsd(selectedPool.baseTokenPriceUsd, 4)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
                  <div className="text-xs text-slate-400">Pool Reserve USD</div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {formatCompactUsd(selectedPool.reserveInUsd)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
                  <div className="text-xs text-slate-400">5m Realized Vol</div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {analysis ? `${analysis.volatilityPct.toFixed(2)}%` : "—"}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
                  <div className="text-xs text-slate-400">Safe Max Size</div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-emerald-400">
                    {analysis ? formatCompactUsd(analysis.safeMaxSizeUsd) : "—"}
                  </div>
                </div>
              </div>

              {/* Execution Size Ladder */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-white">
                    Jupiter Swap v2 Execution Size Ladder (USDC → {selectedPool.symbol})
                  </h3>
                  <form onSubmit={handleCustomSizeSubmit} className="flex gap-2">
                    <input
                      type="number"
                      min="1"
                      step="any"
                      value={customSizeInput}
                      onChange={(e) => setCustomSizeInput(e.target.value)}
                      placeholder="Custom USD..."
                      className="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs tabular-nums text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={analysisLoading}
                      className="rounded-lg bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-200 transition hover:bg-slate-700 disabled:opacity-50"
                    >
                      Quote
                    </button>
                  </form>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400">
                        <th className="py-2 pr-3 font-medium">Order Size</th>
                        <th className="py-2 px-3 font-medium">Exec Price</th>
                        <th className="py-2 px-3 font-medium">Dev vs CG</th>
                        <th className="py-2 px-3 font-medium">% of Reserve</th>
                        <th className="py-2 px-3 font-medium">Router</th>
                        <th className="py-2 pl-3 text-right font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 tabular-nums">
                      {analysisLoading && !analysis ? (
                        <tr>
                          <td colSpan={6} className="py-6 text-center text-slate-400">
                            Fetching live Jupiter Swap v2 quotes...
                          </td>
                        </tr>
                      ) : (
                        analysis?.ladder.map((row) => (
                          <tr key={row.sizeUsd} className="hover:bg-slate-800/30">
                            <td className="py-2.5 pr-3 font-semibold text-white">
                              {formatCompactUsd(row.sizeUsd)}
                            </td>
                            <td className="py-2.5 px-3 text-slate-200">
                              {formatUsd(row.effectiveExecutionPriceUsd, 4)}
                            </td>
                            <td
                              className={`py-2.5 px-3 font-medium ${
                                row.deviationPct === null
                                  ? "text-slate-500"
                                  : Math.abs(row.deviationPct) > 1.5
                                    ? "text-rose-400"
                                    : "text-emerald-400"
                              }`}
                            >
                              {row.deviationPct === null
                                ? "—"
                                : `${row.deviationPct >= 0 ? "+" : ""}${row.deviationPct.toFixed(2)}%`}
                            </td>
                            <td className="py-2.5 px-3 text-slate-300">
                              {row.poolImpactRatioPct.toFixed(3)}%
                            </td>
                            <td className="py-2.5 px-3 text-slate-400">
                              {row.router}
                            </td>
                            <td className="py-2.5 pl-3 text-right">
                              <span
                                className={`inline-block rounded border px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClass(
                                  row.status,
                                )}`}
                              >
                                {row.status}
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Sparkline */}
              <OhlcvSparkline closes={analysis?.closes ?? []} />

              {/* Phase 4 Interactive Execution Panel */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">
                    Execute Swap (USDC → {selectedPool.symbol})
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[1, 5].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => {
                          setExecSizeUsd(amt);
                          setRiskConfirmed(false);
                        }}
                        className={`rounded-md border px-2.5 py-1 text-xs font-semibold tabular-nums transition ${
                          execSizeUsd === amt
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600"
                        }`}
                      >
                        ${amt}
                      </button>
                    ))}
                    {analysis && analysis.safeMaxSizeUsd > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setExecSizeUsd(analysis.safeMaxSizeUsd);
                          setRiskConfirmed(false);
                        }}
                        className={`rounded-md border px-2.5 py-1 text-xs font-semibold tabular-nums transition ${
                          execSizeUsd === analysis.safeMaxSizeUsd
                            ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                            : "border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600"
                        }`}
                      >
                        Safe Max ({formatCompactUsd(analysis.safeMaxSizeUsd)})
                      </button>
                    )}
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      value={execSizeUsd}
                      onChange={(e) => {
                        setExecSizeUsd(Number(e.target.value));
                        setRiskConfirmed(false);
                      }}
                      className="w-24 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs tabular-nums text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                </div>

                {exceedsSafeMax && (
                  <div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                    <div className="font-semibold">
                      Warning: Order size exceeds Safe Max ({formatCompactUsd(analysis?.safeMaxSizeUsd ?? 0)}) or pool is marked AVOID.
                    </div>
                    <label className="mt-2 flex cursor-pointer items-center gap-2 text-amber-100">
                      <input
                        type="checkbox"
                        checked={riskConfirmed}
                        onChange={(e) => setRiskConfirmed(e.target.checked)}
                        className="rounded border-amber-400"
                      />
                      I understand the slippage/liquidity risk and want to proceed.
                    </label>
                  </div>
                )}

                {execStatus && (
                  <div className="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                    Status: <span className="font-semibold">{execStatus}</span>
                    {txSignature && (
                      <div className="mt-1">
                        <a
                          href={`https://solscan.io/tx/${txSignature}`}
                          target="_blank"
                          rel="noreferrer"
                          className="underline hover:text-emerald-200"
                        >
                          View on Solscan: {txSignature.slice(0, 12)}...
                        </a>
                      </div>
                    )}
                  </div>
                )}

                {execError && (
                  <div className="mb-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {execError}
                  </div>
                )}

                {!publicKey ? (
                  <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-4 py-3 text-center text-xs text-slate-400">
                    Connect your Solana wallet in the header to sign and execute swaps.
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={
                      executing ||
                      execSizeUsd <= 0 ||
                      !Number.isFinite(execSizeUsd) ||
                      (exceedsSafeMax && !riskConfirmed)
                    }
                    onClick={() => void handleExecuteSwap()}
                    className="w-full rounded-xl bg-emerald-500 px-4 py-3 text-sm font-bold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
                  >
                    {executing
                      ? execStatus ?? "Executing..."
                      : `Execute $${execSizeUsd.toLocaleString("en-US")} Swap via Jupiter v2`}
                  </button>
                )}
              </div>
            </>
          )}
        </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-800 bg-slate-900/50 px-6 py-3 text-center text-xs text-slate-500">
        <a
          href="https://www.coingecko.com/en/api"
          target="_blank"
          rel="noreferrer"
          className="transition hover:text-emerald-400"
        >
          Data powered by CoinGecko API
        </a>
      </footer>
    </div>
  );
}
