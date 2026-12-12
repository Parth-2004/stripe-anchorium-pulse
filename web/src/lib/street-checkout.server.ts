import { getAddress, isAddress, parseEventLogs, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hex } from "viem";
import { agentIdAbi } from "./agent-id-abi";
import { db } from "./bindings.server";
import { getPublicClient } from "./chain.server";
import type { AppConfig } from "./config-types";
import { sameAddress } from "./format";
import { getFxRates } from "./pricing.server";
import { pulseCheckoutAbi } from "./pulse-checkout-abi";
import { stripe, StripeError, stripeConfigured } from "./stripe-client.server";
import {
  DEFAULT_MAX_ORDER_USD_E8,
  LedgerError,
  streetCron,
  streetSecretKey,
  type FoundEvent,
  type OnchainOrder,
  type Prices,
  type StreetChain,
  type StreetDeps,
  type StreetLedger,
} from "./street-checkout-core";

/**
 * The real dependencies for Lane 1 (street-checkout-core.ts holds the logic): the PulseCheckout contract on BNB Smart
 * Chain through the app's viem client, Stripe Payment Records through the fetch client, D1, and the AES-GCM key.
 *
 * PULSE_CHECKOUT_ADDRESS switches the on-chain part on. Unset (or no contract at that address), every screen still
 * works for parsing UPI QRs and previewing quotes, and the lock / accept actions say "Needs the PulseCheckout contract".
 */

/** Chainlink BNB / USD on BSC mainnet (8 decimals), the feed PulseCheckout is deployed with. */
export const BNB_USD_FEED: Address = "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE";
/** Same as PulseCheckout's deploy staleness: an older price would make createOrder revert with PriceUnavailable. */
const FEED_MAX_AGE_SEC = 300;
const aggregatorAbi = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

function envVar(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

/** PULSE_CHECKOUT_ADDRESS, if it is a real (non-zero) address. */
export function checkoutAddress(): Address | null {
  const v = envVar("PULSE_CHECKOUT_ADDRESS");
  return v && isAddress(v) && v.toLowerCase() !== zeroAddress ? getAddress(v) : null;
}

const codeCache = new Map<string, { at: number; deployed: boolean }>();

/** Whether PulseCheckout has code at the configured address (cached 5 minutes). Null when the RPC can't say. */
export async function checkoutDeployed(cfg: AppConfig, address: Address): Promise<boolean | null> {
  const key = `${cfg.chainId}:${address}`;
  const hit = codeCache.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.deployed;
  try {
    const code = await getPublicClient(cfg).getCode({ address });
    const deployed = !!code && code !== "0x";
    codeCache.set(key, { at: Date.now(), deployed });
    return deployed;
  } catch {
    return null;
  }
}

const cache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

function makeChain(cfg: AppConfig, address: Address): StreetChain {
  const client = getPublicClient(cfg);
  const usdt = (cfg.usdt ?? cfg.tokens.USDT) as Address;
  const blockTime = async (blockNumber: bigint) => Number((await client.getBlock({ blockNumber })).timestamp);
  return {
    address,
    usdt,
    async getTx(hash) {
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash: hash as Hex });
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
      const logs = parseEventLogs({ abi: pulseCheckoutAbi, logs: receipt.logs.filter((l) => sameAddress(l.address, address)) }).map((l) => ({
        name: l.eventName as string,
        args: l.args as unknown as Record<string, unknown>,
      }));
      return {
        hash: receipt.transactionHash.toLowerCase(),
        ok: receipt.status === "success",
        from: receipt.from.toLowerCase(),
        to: receipt.to ? receipt.to.toLowerCase() : null,
        blockNumber: receipt.blockNumber,
        blockTime: await blockTime(receipt.blockNumber),
        logs,
      };
    },
    async getOrder(id): Promise<OnchainOrder> {
      const o = await client.readContract({ address, abi: pulseCheckoutAbi, functionName: "getOrder", args: [id] });
      return {
        status: Number(o.status),
        buyer: o.buyer,
        helper: o.helper,
        token: o.token,
        amount: o.amount,
        fee: o.fee,
        bond: o.bond,
        fiatMinor: o.fiatMinor,
        vendorCommit: o.vendorCommit,
        utrHash: o.utrHash,
        acceptBy: Number(o.acceptBy),
        payBy: Number(o.payBy),
        confirmBy: Number(o.confirmBy),
        resolveBy: Number(o.resolveBy),
      };
    },
    async isAgentHolder(addr) {
      // The exact Agent ID contract PulseCheckout checks in accept() (agentId.balanceOf(helper) > 0).
      const agentId = await cached(`agentId:${address}`, 3_600_000, () => client.readContract({ address, abi: pulseCheckoutAbi, functionName: "agentId" }));
      const balance = await client.readContract({ address: agentId, abi: agentIdAbi, functionName: "balanceOf", args: [addr as Address] });
      return balance > 0n;
    },
    async helperStats(addr) {
      const [registered, completedCount, lostDisputes, handle] = await client.readContract({ address, abi: pulseCheckoutAbi, functionName: "helperStats", args: [addr as Address] });
      return { registered, completedCount: Number(completedCount), lostDisputes: Number(lostDisputes), handle };
    },
    owed: (token, addr) => client.readContract({ address, abi: pulseCheckoutAbi, functionName: "owed", args: [token as Address, addr as Address] }),
    arbiter: () => client.readContract({ address, abi: pulseCheckoutAbi, functionName: "arbiter" }),
    maxOrderUsdE8: () => cached(`max:${address}`, 60_000, () => client.readContract({ address, abi: pulseCheckoutAbi, functionName: "maxOrderUsdE8" })),
    async findEvent(name, id, fromBlock): Promise<FoundEvent | null> {
      // Newest first, 5,000 blocks per query (public RPC limits), at most 40 queries (~200k blocks, ~1.7 days).
      const latest = await client.getBlockNumber();
      const floor = fromBlock ?? (latest > 200_000n ? latest - 200_000n : 0n);
      let to = latest;
      for (let i = 0; i < 40 && to >= floor; i++) {
        const from = to - 4_999n > floor ? to - 4_999n : floor;
        const logs = await client.getContractEvents({ address, abi: pulseCheckoutAbi, eventName: name, args: { id }, fromBlock: from, toBlock: to });
        const l = logs[0];
        if (l) return { txHash: l.transactionHash.toLowerCase(), blockNumber: l.blockNumber, blockTime: await blockTime(l.blockNumber), args: l.args as unknown as Record<string, unknown> };
        if (from === 0n) break;
        to = from - 1n;
      }
      return null;
    },
  };
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error("Stripe didn't answer in time")), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

function makeLedger(): StreetLedger | null {
  if (!stripeConfigured()) return null;
  const post = async (path: string, params: Record<string, unknown>, key: string) => {
    try {
      return await withTimeout(stripe.post<{ id: string }>(path, params, key), 20_000);
    } catch (e) {
      if (e instanceof StripeError) {
        // 5xx, rate limits and idempotency-in-progress (409) are worth retrying; a 4xx request error is not, except a
        // timestamp Stripe sees as a moment in the future (clock skew): it is in the past on the next try.
        const retryable = e.status >= 500 || e.status === 429 || e.status === 409 || e.code === "not_configured" || (e.status === 400 && /in the future/i.test(e.message));
        throw new LedgerError(`Stripe ${e.status}: ${e.message}`, retryable, e.status);
      }
      throw new LedgerError((e as Error).message, true);
    }
  };
  return {
    reportPayment: (params, key) => post("/v1/payment_records/report_payment", params, key),
    reportRefund: (id, params, key) => post(`/v1/payment_records/${encodeURIComponent(id)}/report_refund`, params, key),
  };
}

// The resolved key is cached, never the promise: Workers drop a promise that outlives the request that created it.
let keyCache: { secret: string; key: CryptoKey } | null = null;
async function secretKey(): Promise<CryptoKey> {
  const secret = envVar("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET is not set");
  if (!keyCache || keyCache.secret !== secret) keyCache = { secret, key: await streetSecretKey(secret) };
  return keyCache.key;
}

/** Stripe Custom Payment Method Type (cpmt_…) for Payment Records, if one was created in the Dashboard. */
function paymentMethodType(): string | null {
  const v = envVar("STRIPE_STREET_PAYMENT_METHOD_TYPE");
  return v && /^cpmt_[A-Za-z0-9]+$/.test(v) ? v : null;
}

export type StreetSetup = { address: Address | null; deployed: boolean | null };

export async function streetSetup(cfg: AppConfig): Promise<StreetSetup> {
  const address = checkoutAddress();
  return { address, deployed: address ? await checkoutDeployed(cfg, address) : null };
}

export async function streetDeps(cfg: AppConfig): Promise<StreetDeps> {
  const setup = await streetSetup(cfg);
  // If the RPC can't tell whether the contract exists, keep it on: actions then fail with a network error, not a
  // misleading "needs the contract".
  const live = setup.address && setup.deployed !== false ? setup.address : null;
  return {
    db: db(),
    chainId: cfg.chainId,
    chain: live ? makeChain(cfg, live) : null,
    ledger: makeLedger(),
    key: await secretKey(),
    now: () => Date.now(),
    paymentMethodType: paymentMethodType(),
  };
}

/** INR per USD (refused if only the offline fallback is available) and a fresh Chainlink BNB / USD price. */
export async function streetPrices(cfg: AppConfig): Promise<Prices | null> {
  const fx = await getFxRates();
  if (fx.fallback || !(fx.perUsd.INR > 0)) return null;
  let bnbUsdE8: bigint | null = null;
  let bnbSource: string | null = null;
  try {
    const [, answer, , updatedAt] = await getPublicClient(cfg).readContract({ address: BNB_USD_FEED, abi: aggregatorAbi, functionName: "latestRoundData" });
    const age = Math.floor(Date.now() / 1000) - Number(updatedAt);
    if (answer > 0n && Number(updatedAt) > 0 && age <= FEED_MAX_AGE_SEC) {
      bnbUsdE8 = answer;
      bnbSource = "Chainlink BNB/USD";
    }
  } catch {
    /* BNB quotes are refused; USDT still works */
  }
  return { inrPerUsdE8: BigInt(Math.round(fx.perUsd.INR * 1e8)), bnbUsdE8, fxSource: fx.source, bnbSource };
}

export async function streetMaxOrderUsdE8(deps: StreetDeps): Promise<bigint> {
  if (!deps.chain) return DEFAULT_MAX_ORDER_USD_E8;
  try {
    return await deps.chain.maxOrderUsdE8();
  } catch {
    return DEFAULT_MAX_ORDER_USD_E8;
  }
}

/** Cron (every minute): purge expired PII, expire stale drafts, catch active orders up, retry Stripe ledger sync. */
export async function runStreetCron(cfg: AppConfig): Promise<void> {
  if (!envVar("AUTH_SECRET")) return;
  const out = await streetCron(await streetDeps(cfg));
  const busy = Object.entries(out).filter(([, v]) => v !== 0);
  if (busy.length) console.log(`[street-checkout cron] ${busy.map(([k, v]) => `${k}=${v}`).join(" ")}`);
}
