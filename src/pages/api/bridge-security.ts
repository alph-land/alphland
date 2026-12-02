/**
 * GET /api/bridge-security
 *
 * Monitors the Alephium TokenBridge health from both sides:
 * - Alephium side: wrapped token supplies + bridge contract token holdings
 * - Ethereum side: bridge contract collateral balances via Etherscan
 *
 * The core security invariant: wrapped supply on Alephium ≤ locked collateral on Ethereum.
 * Any surplus signals a potential exploit (e.g. forged VAA minting).
 *
 * Also checks the EIP-1967 implementation slot of the Ethereum bridge proxy
 * against the known implementation, to catch unannounced upgrades.
 *
 * Results are cached in memory and at the CDN for CACHE_TTL_MS so page views
 * don't each fan out to Etherscan.
 */
import type { NextApiRequest, NextApiResponse } from "next";

const ALPH_NODE = "https://node.mainnet.alephium.org";
const ETHERSCAN_API = "https://api.etherscan.io/v2/api?chainid=1";

// Alephium bridge contracts
const ALPH_BRIDGE_ADDRESS = "23Fj7xr1pxWfYLixz3aBC3u5dUJVpAjXArbpiYWxeGjQT";

// Ethereum TokenBridge — proxy is the canonical address, implementation executes transfers
const ETH_BRIDGE_ADDRESS = "0x579a3bDE631c3d8068CbFE3dc45B0F14EC18dD43";
const ETH_BRIDGE_IMPL = "0x0F843945075DF4EA9C8a21f0e0CcFD5eB073eEAb";

// bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
const EIP1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const WETH_ADDRESS = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
// keccak256("Withdrawal(address,uint256)") — emitted by WETH9.withdraw, which
// completeTransferAndUnwrapETH calls instead of an ERC-20 transfer.
const WETH_WITHDRAWAL_TOPIC =
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
// ~30 days of Ethereum blocks (12s block time)
const UNWRAP_LOOKBACK_BLOCKS = 216_000;

const CACHE_TTL_MS = 60_000;

// Wrapped tokens on Alephium (bridged from ETH side)
const BRIDGE_TOKENS = [
  {
    symbol: "USDT",
    alphTokenId: "zSRgc7goAYUgYsEBYdAzogyyeKv3ne3uvWb3VDtxnaEK",
    ethTokenAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimalsAlph: 6,
    decimalsEth: 6,
    coingeckoId: "tether",
  },
  {
    symbol: "USDC",
    alphTokenId: "22Nb9JajRpAh9A2fWNgoKt867PA6zNyi541rtoraDfKXV",
    ethTokenAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    decimalsAlph: 6,
    decimalsEth: 6,
    coingeckoId: "usd-coin",
  },
  {
    symbol: "WETH",
    alphTokenId: "vP6XSUyjmgWCB2B9tD5Rqun56WJqDdExWnfwZVEqzhQb",
    ethTokenAddress: WETH_ADDRESS,
    decimalsAlph: 18,
    decimalsEth: 18,
    coingeckoId: "weth",
  },
  {
    symbol: "WBTC",
    alphTokenId: "xUTp3RXGJ1fJpCGqsAY6GgyfRQ3WQ1MdcYR1SiwndAbR",
    ethTokenAddress: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    decimalsAlph: 8,
    decimalsEth: 8,
    coingeckoId: "wrapped-bitcoin",
  },
];

// Wrapped supply must never exceed collateral. A surplus of at most 1 bp is
// reported as a warning (the two sides are read a few seconds apart);
// anything larger is critical.
const SKEW_TOLERANCE_BPS = BigInt(1);

type HealthStatus = "healthy" | "warning" | "critical" | "unknown";

export type BridgeTokenStatus = {
  symbol: string;
  alphTokenId: string;
  // Alephium side: how many wrapped tokens exist
  alphSupplyRaw: string | null;
  alphSupply: number | null;
  alphSupplyUsd: number | null;
  // Ethereum side: how many tokens are locked in the bridge
  ethLockedRaw: string | null;
  ethLocked: number | null;
  ethLockedUsd: number | null;
  // Health
  discrepancyPct: number | null;
  status: HealthStatus;
  priceUsd: number | null;
};

export type BridgeWithdrawal = {
  txHash: string;
  timestamp: number;
  token: string;
  amount: number;
  amountUsd: number | null;
  // null for WETH unwraps: native ETH goes out in an internal tx
  recipient: string | null;
  kind: "erc20" | "unwrap";
  isLarge: boolean; // amountUsd > $10K
  isDense: boolean; // part of 3+ withdrawals within 10 minutes
};

export type ImplementationCheck = {
  proxy: string;
  expected: string;
  actual: string | null;
  status: "match" | "mismatch" | "unknown";
};

export type BridgeSecurityData = {
  tokens: BridgeTokenStatus[];
  withdrawals: BridgeWithdrawal[];
  withdrawalAlert: boolean;
  withdrawalsComplete: boolean;
  implementation: ImplementationCheck;
  ethBridgeAddress: string;
  alphBridgeAddress: string;
  // "degraded": no anomaly found, but at least one check could not run
  overallStatus: HealthStatus | "degraded";
  issues: string[];
  ethDataAvailable: boolean;
  checkedAt: number;
};

async function fetchJSON<T>(
  url: string,
  timeoutMs = 8000,
): Promise<{ ok: boolean; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, data: null };
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    clearTimeout(timer);
    return { ok: false, data: null };
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Fetch wrapped token total supply from the Alephium node contract state.
// For bridged tokens in this Wormhole fork, mutFields[0] is the U256 total supply.
async function fetchAlphTokenSupply(tokenId: string): Promise<string | null> {
  type ContractState = {
    mutFields: Array<{ type: string; value: string }>;
  };
  const result = await fetchJSON<ContractState>(
    `${ALPH_NODE}/contracts/${tokenId}/state`,
  );
  if (!result.ok || !result.data) return null;
  const first = result.data.mutFields?.[0];
  if (first?.type === "U256") return first.value;
  return null;
}

// Fetch Ethereum ERC-20 balance of an address via Etherscan
async function fetchEthTokenBalance(
  tokenAddress: string,
  holderAddress: string,
  apiKey: string,
): Promise<string | null> {
  type EtherscanBalance = { status: string; result: string };
  const url = `${ETHERSCAN_API}&module=account&action=tokenbalance&contractaddress=${tokenAddress}&address=${holderAddress}&tag=latest&apikey=${apiKey}`;
  const result = await fetchJSON<EtherscanBalance>(url);
  if (!result.ok || result.data?.status !== "1") return null;
  return result.data.result;
}

type RpcResult = { result?: string; error?: unknown };

// Read the EIP-1967 implementation slot of the bridge proxy.
async function fetchImplementation(apiKey: string): Promise<string | null> {
  const url = `${ETHERSCAN_API}&module=proxy&action=eth_getStorageAt&address=${ETH_BRIDGE_ADDRESS}&position=${EIP1967_IMPL_SLOT}&tag=latest&apikey=${apiKey}`;
  const result = await fetchJSON<RpcResult>(url);
  const word = result.data?.result;
  if (!result.ok || typeof word !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(word))
    return null;
  return `0x${word.slice(-40)}`;
}

async function fetchLatestBlock(apiKey: string): Promise<number | null> {
  const url = `${ETHERSCAN_API}&module=proxy&action=eth_blockNumber&apikey=${apiKey}`;
  const result = await fetchJSON<RpcResult>(url);
  const hex = result.data?.result;
  if (!result.ok || typeof hex !== "string" || !hex.startsWith("0x")) return null;
  const n = parseInt(hex, 16);
  return Number.isFinite(n) ? n : null;
}

// Fetch token prices from Coingecko (free tier, no key needed)
async function fetchTokenPrices(
  ids: string[],
): Promise<Record<string, number>> {
  type CgPrices = Record<string, { usd: number }>;
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd`;
  const result = await fetchJSON<CgPrices>(url, 10000);
  if (!result.ok || !result.data) return {};
  const prices: Record<string, number> = {};
  for (const [id, val] of Object.entries(result.data)) {
    if (val?.usd) prices[id] = val.usd;
  }
  return prices;
}

type WithdrawalCandidate = Omit<BridgeWithdrawal, "isDense">;

// WETH paid out via completeTransferAndUnwrapETH never shows up as an ERC-20
// transfer: WETH9.withdraw burns the bridge's balance (Withdrawal event) and
// the bridge forwards native ETH in an internal tx.
async function fetchRecentUnwraps(
  apiKey: string,
  wethPrice: number | null,
): Promise<WithdrawalCandidate[] | null> {
  type EtherscanLog = {
    data: string;
    timeStamp: string;
    transactionHash: string;
  };
  type EtherscanLogsResponse = {
    status: string;
    message: string;
    result: EtherscanLog[] | string;
  };

  const latest = await fetchLatestBlock(apiKey);
  if (latest == null) return null;
  await delay(250);

  const bridgeTopic = `0x${ETH_BRIDGE_ADDRESS.slice(2).toLowerCase().padStart(64, "0")}`;
  const fromBlock = Math.max(0, latest - UNWRAP_LOOKBACK_BLOCKS);
  const url = `${ETHERSCAN_API}&module=logs&action=getLogs&address=${WETH_ADDRESS}&topic0=${WETH_WITHDRAWAL_TOPIC}&topic0_1_opr=and&topic1=${bridgeTopic}&fromBlock=${fromBlock}&toBlock=latest&page=1&offset=1000&apikey=${apiKey}`;
  const result = await fetchJSON<EtherscanLogsResponse>(url, 12000);
  if (!result.ok || !result.data) return null;
  // Etherscan returns status "0" with "No records found" for an empty window
  if (result.data.status !== "1") {
    return /no records/i.test(result.data.message) ? [] : null;
  }
  if (!Array.isArray(result.data.result)) return null;

  return result.data.result.map((log) => {
    const amount = Number(BigInt(log.data)) / 1e18;
    return {
      txHash: log.transactionHash,
      timestamp: parseInt(log.timeStamp, 16) * 1000,
      token: "ETH",
      amount,
      amountUsd: wethPrice != null ? amount * wethPrice : null,
      recipient: null,
      kind: "unwrap" as const,
      isLarge: wethPrice != null ? amount * wethPrice > 10_000 : false,
    };
  });
}

// Fetch recent outgoing ERC-20 transfers from the ETH bridge contract.
// Queries each token contract individually filtered to the bridge address —
// this is more reliable than querying the bridge address directly, which can
// be buried under incoming deposits in the generic tokentx endpoint.
async function fetchRecentWithdrawals(
  apiKey: string,
  prices: Record<string, number>,
): Promise<{ withdrawals: BridgeWithdrawal[]; complete: boolean }> {
  type EtherscanTx = {
    hash: string;
    timeStamp: string;
    from: string;
    to: string;
    contractAddress: string;
    value: string;
    tokenSymbol: string;
    tokenDecimal: string;
  };
  type EtherscanResponse = { status: string; result: EtherscanTx[] | string };

  const bridgeAddresses = new Set([
    ETH_BRIDGE_ADDRESS.toLowerCase(),
    ETH_BRIDGE_IMPL.toLowerCase(),
  ]);

  let complete = true;

  // Query each token contract sequentially — parallel calls exhaust the free-tier rate limit.
  const perTokenResults: EtherscanTx[][] = [];
  for (const token of BRIDGE_TOKENS) {
    const url = `${ETHERSCAN_API}&module=account&action=tokentx&contractaddress=${token.ethTokenAddress}&address=${ETH_BRIDGE_ADDRESS}&sort=desc&page=1&offset=20&apikey=${apiKey}`;
    const result = await fetchJSON<EtherscanResponse>(url, 12000);
    if (
      result.ok &&
      result.data?.status === "1" &&
      Array.isArray(result.data.result)
    ) {
      perTokenResults.push(result.data.result as EtherscanTx[]);
    } else {
      complete = false;
      perTokenResults.push([]);
    }
    await delay(250);
  }

  // Merge, deduplicate, keep only outgoing (from == bridge)
  const seen = new Set<string>();
  const outgoing: EtherscanTx[] = [];
  for (const txns of perTokenResults) {
    for (const tx of txns) {
      if (seen.has(tx.hash)) continue;
      seen.add(tx.hash);
      if (bridgeAddresses.has(tx.from.toLowerCase())) {
        outgoing.push(tx);
      }
    }
  }

  const tokenMap = new Map(
    BRIDGE_TOKENS.map((t) => [t.ethTokenAddress.toLowerCase(), t]),
  );

  const candidates: WithdrawalCandidate[] = outgoing.map((tx) => {
    const token = tokenMap.get(tx.contractAddress.toLowerCase());
    const decimals = token
      ? token.decimalsEth
      : parseInt(tx.tokenDecimal) || 18;
    const amount = Number(BigInt(tx.value)) / Math.pow(10, decimals);
    const symbol = token?.symbol ?? tx.tokenSymbol;
    const priceUsd = token ? (prices[token.coingeckoId] ?? null) : null;
    const amountUsd = priceUsd != null ? amount * priceUsd : null;

    return {
      txHash: tx.hash,
      timestamp: parseInt(tx.timeStamp) * 1000,
      token: symbol,
      amount,
      amountUsd,
      recipient: tx.to,
      kind: "erc20" as const,
      isLarge: amountUsd != null ? amountUsd > 10_000 : false,
    };
  });

  const unwraps = await fetchRecentUnwraps(apiKey, prices["weth"] ?? null);
  if (unwraps == null) complete = false;
  else candidates.push(...unwraps);

  candidates.sort((a, b) => b.timestamp - a.timestamp);

  const withdrawals: BridgeWithdrawal[] = candidates
    .slice(0, 20)
    .map((w) => ({ ...w, isDense: false }));

  // Dense detection: flag any withdrawal in a cluster of 3+ within 10 min
  const TEN_MIN_MS = 10 * 60 * 1000;
  for (let i = 0; i < withdrawals.length; i++) {
    const cluster = withdrawals.filter(
      (w) => Math.abs(w.timestamp - withdrawals[i].timestamp) <= TEN_MIN_MS,
    );
    if (cluster.length >= 3) withdrawals[i].isDense = true;
  }

  return { withdrawals, complete };
}

// Compare in raw units (decimals are equal on both sides for every token).
function classifySupply(
  alphRaw: string | null,
  ethRaw: string | null,
): HealthStatus {
  if (alphRaw == null || ethRaw == null) return "unknown";
  const supply = BigInt(alphRaw);
  const locked = BigInt(ethRaw);
  const surplus = supply - locked;
  if (surplus <= BigInt(0)) return "healthy";
  if (locked > BigInt(0) && surplus * BigInt(10_000) <= locked * SKEW_TOLERANCE_BPS)
    return "warning";
  return "critical";
}

async function buildReport(): Promise<BridgeSecurityData> {
  const etherscanKey = process.env.ETHERSCAN_API_KEY ?? "";
  const ethDataAvailable = etherscanKey.length > 0;

  // Phase 1: fetch prices + all Alephium supplies in parallel (no rate limits)
  const coingeckoIds = BRIDGE_TOKENS.map((t) => t.coingeckoId);
  const [prices, alphSupplies] = await Promise.all([
    fetchTokenPrices(coingeckoIds),
    Promise.all(BRIDGE_TOKENS.map((t) => fetchAlphTokenSupply(t.alphTokenId))),
  ]);

  // Phase 2: fetch ETH locked balances sequentially — Etherscan free tier is 5 req/s,
  // staggering by 250ms keeps us safely under the limit across all calls in this handler.
  const ethLockedRaws: (string | null)[] = [];
  let actualImpl: string | null = null;
  if (ethDataAvailable) {
    for (const token of BRIDGE_TOKENS) {
      ethLockedRaws.push(
        await fetchEthTokenBalance(
          token.ethTokenAddress,
          ETH_BRIDGE_ADDRESS,
          etherscanKey,
        ),
      );
      await delay(250);
    }
    actualImpl = await fetchImplementation(etherscanKey);
    await delay(250);
  } else {
    ethLockedRaws.push(...BRIDGE_TOKENS.map(() => null));
  }

  // Phase 3: fetch withdrawals (also uses Etherscan — runs after phase 2)
  const { withdrawals, complete: withdrawalsComplete } = ethDataAvailable
    ? await fetchRecentWithdrawals(etherscanKey, prices)
    : { withdrawals: [], complete: false };

  const tokens: BridgeTokenStatus[] = BRIDGE_TOKENS.map((token, i) => {
    const alphSupplyRaw = alphSupplies[i];
    const ethLockedRaw = ethLockedRaws[i];
    const priceUsd = prices[token.coingeckoId] ?? null;

    const alphSupply =
      alphSupplyRaw != null
        ? Number(BigInt(alphSupplyRaw)) / Math.pow(10, token.decimalsAlph)
        : null;

    const ethLocked =
      ethLockedRaw != null
        ? Number(BigInt(ethLockedRaw)) / Math.pow(10, token.decimalsEth)
        : null;

    const alphSupplyUsd =
      alphSupply != null && priceUsd != null ? alphSupply * priceUsd : null;
    const ethLockedUsd =
      ethLocked != null && priceUsd != null ? ethLocked * priceUsd : null;

    // Display only — the status below is computed in exact integer units.
    let discrepancyPct: number | null = null;
    if (alphSupply !== null && ethLocked !== null && ethLocked > 0) {
      discrepancyPct = ((alphSupply - ethLocked) / ethLocked) * 100;
    } else if (alphSupply !== null && ethLocked === 0 && alphSupply > 0) {
      discrepancyPct = 100;
    }

    return {
      symbol: token.symbol,
      alphTokenId: token.alphTokenId,
      alphSupplyRaw,
      alphSupply,
      alphSupplyUsd,
      ethLockedRaw,
      ethLocked,
      ethLockedUsd,
      discrepancyPct,
      status: classifySupply(alphSupplyRaw, ethLockedRaw),
      priceUsd,
    };
  });

  const implementation: ImplementationCheck = {
    proxy: ETH_BRIDGE_ADDRESS,
    expected: ETH_BRIDGE_IMPL,
    actual: actualImpl,
    status:
      actualImpl == null
        ? "unknown"
        : actualImpl.toLowerCase() === ETH_BRIDGE_IMPL.toLowerCase()
          ? "match"
          : "mismatch",
  };

  const withdrawalAlert = withdrawals.some((w) => w.isDense && w.isLarge);

  const issues: string[] = [];
  for (const t of tokens) {
    if (t.status === "critical")
      issues.push(`${t.symbol}: wrapped supply exceeds locked collateral`);
    else if (t.status === "warning")
      issues.push(
        `${t.symbol}: wrapped supply slightly exceeds collateral (within read-skew tolerance)`,
      );
  }
  if (implementation.status === "mismatch")
    issues.push(
      `Bridge proxy implementation changed to ${implementation.actual}`,
    );
  if (withdrawalAlert)
    issues.push("Cluster of large withdrawals within 10 minutes");

  const failed: string[] = [];
  if (ethDataAvailable) {
    for (const t of tokens)
      if (t.status === "unknown") failed.push(`${t.symbol} supply check`);
    if (implementation.status === "unknown")
      failed.push("implementation check");
    if (!withdrawalsComplete) failed.push("withdrawal history");
  }

  let overallStatus: BridgeSecurityData["overallStatus"];
  if (
    tokens.some((t) => t.status === "critical") ||
    implementation.status === "mismatch"
  ) {
    overallStatus = "critical";
  } else if (tokens.some((t) => t.status === "warning") || withdrawalAlert) {
    overallStatus = "warning";
  } else if (!ethDataAvailable) {
    overallStatus = "unknown";
  } else if (failed.length > 0) {
    overallStatus = "degraded";
  } else {
    overallStatus = "healthy";
  }
  if (failed.length > 0) issues.push(`Could not complete: ${failed.join(", ")}`);

  return {
    tokens,
    withdrawals,
    withdrawalAlert,
    withdrawalsComplete,
    implementation,
    ethBridgeAddress: ETH_BRIDGE_ADDRESS,
    alphBridgeAddress: ALPH_BRIDGE_ADDRESS,
    overallStatus,
    issues,
    ethDataAvailable,
    checkedAt: Date.now(),
  };
}

// Per-instance cache: one upstream fan-out per CACHE_TTL_MS, and concurrent
// requests share the in-flight build instead of each hitting Etherscan.
let cached: BridgeSecurityData | null = null;
let inflight: Promise<BridgeSecurityData> | null = null;

async function getReport(): Promise<BridgeSecurityData> {
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached;
  if (!inflight) {
    inflight = buildReport()
      .then((data) => {
        cached = data;
        return data;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<BridgeSecurityData | { error: string }>,
) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const data = await getReport();
    res.setHeader(
      "Cache-Control",
      `public, s-maxage=${CACHE_TTL_MS / 1000}, stale-while-revalidate=${CACHE_TTL_MS / 1000}`,
    );
    return res.status(200).json(data);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    return res.status(500).json({ error: "Failed to build bridge report" });
  }
}
