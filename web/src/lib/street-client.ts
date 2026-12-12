"use client";

import { useQuery } from "@tanstack/react-query";
import { encodeFunctionData, erc20Abi, formatUnits, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import type { TxStep } from "./hub-calls";
import { pulseCheckoutAbi } from "./pulse-checkout-abi";
import { apiJson } from "./shop-client";
import type { LockParams, OpenOrder, StreetOrderView, StreetQuote, StreetStatus, StreetToken } from "./street-checkout-core";

/** Browser side of Lane 1 Street Checkout (API: worker/routes/street-checkout.ts). */

export type { LockParams, OpenOrder, StreetOrderView, StreetQuote, StreetStatus, StreetToken };

const API = "/api/street-checkout";

export type StreetConfig = {
  contract: Address | null;
  configured: boolean;
  deployed: boolean | null;
  needsContract: boolean;
  chainId: number;
  usdt: Address | null;
  explorerTxBase: string | null;
  explorerAddressBase: string | null;
  limits: { minInrPaise: number; maxInrPaise: number; minFeePaise: number; feeBps: { min: number; max: number; default: number }; quoteTtlSec: number };
  stripeLedger: boolean;
};

export type ParsedShop = { upiMasked: string; name: string | null; amountPaise: number | null; source: "qr" | "upi_id" };
export type Preview = { shop: ParsedShop; quotes: Record<"USDT" | "NATIVE", StreetQuote | { error: string }> | null; feePaise?: number; note?: string };
export type HelperMe = {
  needsContract?: boolean;
  wallet?: string;
  agentHolder?: boolean;
  registered?: boolean;
  completedCount?: number;
  lostDisputes?: number;
  handle?: string;
  arbiter?: boolean;
  owed?: { NATIVE: string; USDT: string };
};
export type Reveal = { upiId: string; merchantName: string | null; amountInrPaise: number; upiDeadline: number; upiLink: string; status: StreetStatus };
export type Evidence = {
  order: StreetOrderView;
  utrMasked: string | null;
  vendor: { answer: string | null; at: number | null } | null;
  helperRecord: { registered: boolean; completedCount: number; lostDisputes: number; handle: string } | null;
  timeline: { kind: string; fromStatus: string | null; toStatus: string | null; txHash: string | null; actor: string | null; detail: string | null; at: number }[];
};

export const streetApi = {
  parse: (body: { qr: string; amountInr?: string; feeBps?: number }) => apiJson<Preview>(`${API}/parse-qr`, { body }),
  create: (body: { qr: string; amountInr?: string; token: StreetToken; feeBps: number; area?: string }) =>
    apiJson<{ order: StreetOrderView; quote: StreetQuote; lock: LockParams }>(`${API}/orders`, { body }),
  requote: (id: string, token?: StreetToken) => apiJson<{ order: StreetOrderView; quote: StreetQuote; lock: LockParams }>(`${API}/orders/${id}/quote`, { body: token ? { token } : {} }),
  verifyLock: (id: string, txHash: string) => apiJson<{ order: StreetOrderView }>(`${API}/orders/${id}/verify-lock`, { body: { txHash } }),
  reveal: (id: string) => apiJson<Reveal>(`${API}/orders/${id}/reveal-upi`, { body: {} }),
  prepareUtr: (id: string, utr: string) => apiJson<{ utrHash: Hex; upiDeadline: number }>(`${API}/orders/${id}/submit-utr`, { body: { utr } }),
  confirmUtrTx: (id: string, txHash: string) => apiJson<{ order: StreetOrderView }>(`${API}/orders/${id}/submit-utr`, { body: { txHash } }),
  verifySettlement: (id: string, txHash: string) => apiJson<{ order: StreetOrderView }>(`${API}/orders/${id}/verify-settlement`, { body: { txHash } }),
  sync: (id: string, txHash?: string) => apiJson<{ order: StreetOrderView }>(`${API}/orders/${id}/sync`, { body: txHash ? { txHash } : {} }),
  evidence: (id: string) => apiJson<Evidence>(`${API}/orders/${id}/evidence`),
  vendorView: (token: string) => apiJson<{ amountInrPaise: number; answer: string | null; open: boolean }>(`${API}/vendor-confirm/${encodeURIComponent(token)}`),
  vendorAnswer: (token: string, received: boolean) => apiJson<{ answer: string }>(`${API}/vendor-confirm/${encodeURIComponent(token)}`, { body: { received } }),
};

export function useStreetConfig() {
  return useQuery({ queryKey: ["street", "config"], queryFn: () => apiJson<StreetConfig>(`${API}/config`), staleTime: 60_000 });
}

export function useStreetOrder(id: string | null) {
  return useQuery({
    queryKey: ["street", "order", id],
    enabled: !!id,
    queryFn: () => apiJson<{ order: StreetOrderView }>(`${API}/orders/${id}`).then((r) => r.order),
    refetchInterval: 8_000,
    retry: 0,
  });
}

export function useOpenOrders(enabled: boolean) {
  return useQuery({
    queryKey: ["street", "open"],
    enabled,
    queryFn: () => apiJson<{ orders: OpenOrder[]; needsContract?: boolean }>(`${API}/helper/open-orders`),
    refetchInterval: 10_000,
  });
}

export function useHelperMe(enabled: boolean) {
  return useQuery({ queryKey: ["street", "me"], enabled, queryFn: () => apiJson<HelperMe>(`${API}/helper/me`), refetchInterval: 30_000 });
}

export function useMyStreetOrders(enabled: boolean) {
  return useQuery({
    queryKey: ["street", "mine"],
    enabled,
    queryFn: () => apiJson<{ orders: StreetOrderView[] }>(`${API}/mine`).then((r) => r.orders),
    refetchInterval: 10_000,
  });
}

export function useDisputes(enabled: boolean) {
  return useQuery({ queryKey: ["street", "disputes"], enabled, queryFn: () => apiJson<{ orders: StreetOrderView[] }>(`${API}/arbiter/disputes`).then((r) => r.orders), refetchInterval: 20_000 });
}

export function useClaimable(address: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["street", "claimable", address],
    enabled: enabled && !!address,
    queryFn: () => apiJson<{ owed: { NATIVE: string; USDT: string } }>(`${API}/claimable?address=${address}`).then((r) => r.owed),
    refetchInterval: 30_000,
  });
}

// ───────────────────────────── transactions ─────────────────────────────

const step = (checkout: Address, label: string, data: Hex, value = 0n): TxStep => ({ label, to: checkout, data, value });

/** USDT allowance the PulseCheckout contract has from `owner` (null if it can't be read: the approval is then included). */
export async function readCheckoutAllowance(client: PublicClient, usdt: Address, owner: Address, checkout: Address): Promise<bigint | null> {
  try {
    return await client.readContract({ address: usdt, abi: erc20Abi, functionName: "allowance", args: [owner, checkout] });
  } catch {
    return null;
  }
}

function approval(usdt: Address, checkout: Address, amount: bigint, allowance: bigint | null, label: string): TxStep[] {
  if (allowance !== null && allowance >= amount) return [];
  return [{ label, to: usdt, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [checkout, amount] }), value: 0n }];
}

export const streetCalls = {
  /** Traveler: lock amount + fee (approve the exact USDT total first). */
  createOrder(lock: LockParams, allowance: bigint | null): TxStep[] {
    const checkout = lock.checkout as Address;
    const token = lock.token as Address;
    const data = encodeFunctionData({
      abi: pulseCheckoutAbi,
      functionName: "createOrder",
      args: [token, BigInt(lock.amountWei), BigInt(lock.feeWei), BigInt(lock.fiatMinor), lock.vendorCommit as Hex, BigInt(lock.acceptBy)],
    });
    const isNative = token.toLowerCase() === zeroAddress;
    return [...(isNative ? [] : approval(token, checkout, BigInt(lock.totalWei), allowance, "Approve exact USDT amount")), step(checkout, "Lock crypto", data, BigInt(lock.value))];
  },
  /** Helper: post the 100 % bond (BNB as value, or USDT after an exact approval). */
  accept(checkout: Address, id: bigint, token: StreetToken, usdt: Address, bond: bigint, allowance: bigint | null): TxStep[] {
    const data = encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "accept", args: [id] });
    if (token === "NATIVE") return [step(checkout, "Accept and post bond", data, bond)];
    return [...approval(usdt, checkout, bond, allowance, "Approve exact USDT bond"), step(checkout, "Accept and post bond", data)];
  },
  registerHelper: (checkout: Address) => [step(checkout, "Register as a helper", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "registerHelper" }))],
  markPaid: (checkout: Address, id: bigint, utrHash: Hex) => [step(checkout, "Mark UPI paid", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "markPaid", args: [id, utrHash] }))],
  confirm: (checkout: Address, id: bigint) => [step(checkout, "Confirm and release", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "confirm", args: [id] }))],
  finalize: (checkout: Address, id: bigint) => [step(checkout, "Release after the window", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "finalize", args: [id] }))],
  dispute: (checkout: Address, id: bigint) => [step(checkout, "Open a dispute", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "dispute", args: [id] }))],
  lapse: (checkout: Address, id: bigint) => [step(checkout, "Reopen the order", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "lapse", args: [id] }))],
  cancelOrder: (checkout: Address, id: bigint) => [step(checkout, "Cancel and refund", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "cancelOrder", args: [id] }))],
  expireOrder: (checkout: Address, id: bigint) => [step(checkout, "Refund the expired order", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "expireOrder", args: [id] }))],
  resolve: (checkout: Address, id: bigint, helperWins: boolean) => [
    step(checkout, helperWins ? "Rule for the helper" : "Rule for the traveler", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "resolve", args: [id, helperWins] })),
  ],
  resolveTimeout: (checkout: Address, id: bigint) => [step(checkout, "Refund after 72 hours", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "resolveTimeout", args: [id] }))],
  claim: (checkout: Address, token: Address) => [step(checkout, "Claim", encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "claim", args: [token] }))],
};

// ───────────────────────────── display ─────────────────────────────

/** "5.0847 USDT" / "0.008474 BNB": enough digits to be exact to about a rupee. */
export function coinText(wei: string | bigint | null | undefined, coin: "BNB" | "USDT"): string {
  if (wei === null || wei === undefined) return "—";
  const v = Number(formatUnits(BigInt(wei), 18));
  const digits = coin === "USDT" ? 4 : 6;
  return `${v.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: Math.min(2, digits) })} ${coin}`;
}

export function countdown(deadline: number | null | undefined, now: number): string | null {
  if (!deadline) return null;
  const left = deadline - now;
  if (left <= 0) return null;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}:${String(s).padStart(2, "0")}`;
}

export const STREET_STATUS_META: Record<StreetStatus, { label: string; tone: "neutral" | "pulse" | "amber" | "rose" | "sky" }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  LOCKED: { label: "Locked · finding a helper", tone: "sky" },
  ACCEPTED: { label: "Helper paying by UPI", tone: "amber" },
  UPI_PAID: { label: "UPI paid · confirm", tone: "amber" },
  SETTLED: { label: "Settled", tone: "pulse" },
  DISPUTED: { label: "Disputed", tone: "rose" },
  REFUNDED: { label: "Refunded", tone: "neutral" },
  NEUTRAL_REFUND: { label: "Refunded (no ruling)", tone: "neutral" },
  CANCELLED: { label: "Cancelled · refunded", tone: "neutral" },
  EXPIRED: { label: "Expired", tone: "neutral" },
};
