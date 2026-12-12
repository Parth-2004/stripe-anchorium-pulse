"use client";

import { track } from "./track";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { erc20Abi, getAddress, isAddress, zeroAddress, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { useConnection, useSendTransaction } from "wagmi";
import { useApp } from "@/components/app-context";
import { useAuthGate, type PaymentSummary } from "@/components/auth-gate-modal";
import { useToast } from "@/components/toast";
import { agentPayHubAbi } from "./abi";
import { agentIdAbi } from "./agent-id-abi";
import type { Coin } from "./coins";
import type { AppConfig } from "./config-types";
import { describeTxError, isUserRejection } from "./errors";
import { hexToFiat, type Fiat } from "./fiat";
import { sameAddress } from "./format";
import type { TokenKind, TxStep } from "./hub-calls";

// ───────────────────────────── small utilities ─────────────────────────────

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/** Unix deadline `seconds` from chain "now" = max(wall clock, latest block time). */
export async function chainDeadline(client: PublicClient, seconds: number): Promise<bigint> {
  const wall = Math.floor(Date.now() / 1000);
  let chainTs = wall;
  try {
    chainTs = Number((await client.getBlock({ blockTag: "latest" })).timestamp);
  } catch {
    /* use wall clock */
  }
  return BigInt(Math.max(wall, chainTs) + seconds);
}

// ───────────────────────────── wallet + profile ─────────────────────────────

export function useMe() {
  const { cfg } = useApp();
  const c = useConnection();
  return {
    address: c.address,
    isConnected: c.isConnected,
    chainId: c.chainId,
    wrongChain: c.isConnected && c.chainId !== cfg.chainId,
    connector: c.connector,
    status: c.status,
  };
}

export type ProfileStruct = {
  active: boolean;
  activatedAt: number;
  paymentsReceived: number;
  paymentsSent: number;
  escrowsCompleted: number;
  uniqueTrustedPayers: number;
  nameHash: Hex;
};

async function readHandle(client: PublicClient, cfg: AppConfig, account: Address): Promise<string | null> {
  if (!cfg.agentId) return null;
  try {
    const h = await client.readContract({ address: cfg.agentId, abi: agentIdAbi, functionName: "handleOf", args: [account] });
    return h ? h.replace(/\.ai$/, "") : null;
  } catch {
    return null;
  }
}

/** The connected wallet's own account: holder status, handle and profile (your own data, so always shown). */
export function useSelfAccount() {
  const { cfg, publicClient } = useApp();
  const { address } = useConnection();
  return useQuery({
    queryKey: ["hub", "self", cfg.hub, address],
    enabled: !!cfg.hub && !!address,
    queryFn: async () => {
      const hub = cfg.hub as Address;
      const me = address as Address;
      const [holder, profile, handle] = await Promise.all([
        publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "isAgentHolder", args: [me] }),
        publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "getProfile", args: [me] }),
        readHandle(publicClient, cfg, me),
      ]);
      return { holder, profile: profile as ProfileStruct, handle };
    },
  });
}

/**
 * Your Agent ID straight from the Agent ID contract (holder + handle), no AgentPayHub needed.
 * The Profile page shows this while the hub isn't deployed, so the card never waits on a query that can't run.
 */
export function useAgentIdentity() {
  const { cfg, publicClient } = useApp();
  const { address } = useConnection();
  return useQuery({
    queryKey: ["agent-id", "self", cfg.agentId, address],
    enabled: !!cfg.agentId && !!address,
    retry: 1,
    queryFn: async () => {
      const me = address as Address;
      const [balance, handle] = await Promise.all([
        publicClient.readContract({ address: cfg.agentId as Address, abi: agentIdAbi, functionName: "balanceOf", args: [me] }).catch(() => null),
        readHandle(publicClient, cfg, me),
      ]);
      return { holder: balance === null ? null : balance > 0n, handle };
    },
  });
}

export type PublicProfileView = {
  address: Address;
  active: boolean;
  handle: string | null;
  profile: ProfileStruct;
};

/** Someone else's profile. The handle is read only when they have opted in (active profile). */
export async function fetchPublicProfile(client: PublicClient, cfg: AppConfig, account: Address): Promise<PublicProfileView> {
  const profile = (await client.readContract({
    address: cfg.hub as Address,
    abi: agentPayHubAbi,
    functionName: "getProfile",
    args: [account],
  })) as ProfileStruct;
  return { address: account, active: profile.active, handle: profile.active ? await readHandle(client, cfg, account) : null, profile };
}

/** Display label for a counterparty: "chai.ai" if opted in, else null (callers fall back to a short address). */
export function usePublicLabel(account: Address | null | undefined) {
  const { cfg, publicClient } = useApp();
  return useQuery({
    queryKey: ["hub", "label", cfg.hub, account],
    enabled: !!cfg.hub && !!account && account !== zeroAddress,
    staleTime: 60_000,
    queryFn: async () => {
      const p = await fetchPublicProfile(publicClient, cfg, account as Address);
      return p.active && p.handle ? `${p.handle}.ai` : null;
    },
  });
}

export type RecipientState =
  | { status: "empty" }
  | { status: "invalid"; message: string }
  | { status: "loading" }
  | { status: "inactive" }
  | { status: "error"; message: string }
  | { status: "ok"; address: Address; handle: string | null; active: boolean; trust: number; escrowsCompleted: number };

/**
 * Resolves "chai", "chai.ai" or 0x… to an opted-in profile. Handles resolve only through `resolveActiveProfile`
 * (never a directory). `allowAnyAddress` (escrow payees) accepts a raw address without an active profile; the
 * contract still requires the payee to hold an Agent ID.
 */
export function useRecipient(input: string, opts: { allowAnyAddress?: boolean } = {}): RecipientState {
  const { cfg, publicClient } = useApp();
  const { address: me } = useConnection();
  const value = useDebounced(input.trim().replace(/^@/, ""), 350);
  const looksValid = !!value && (isAddress(value) || /^[^\s/?#]{1,64}$/.test(value));
  const query = useQuery({
    queryKey: ["hub", "recipient", cfg.hub, value, !!opts.allowAnyAddress],
    enabled: !!cfg.hub && looksValid,
    staleTime: 15_000,
    queryFn: async (): Promise<RecipientState> => {
      let account: Address;
      if (isAddress(value)) {
        account = getAddress(value);
      } else {
        account = await publicClient.readContract({
          address: cfg.hub as Address,
          abi: agentPayHubAbi,
          functionName: "resolveActiveProfile",
          args: [value],
        });
        if (account === zeroAddress) return { status: "inactive" };
      }
      const p = await fetchPublicProfile(publicClient, cfg, account);
      if (!p.active && !opts.allowAnyAddress) return { status: "inactive" };
      return {
        status: "ok",
        address: account,
        handle: p.active ? p.handle : null,
        active: p.active,
        trust: p.active ? p.profile.uniqueTrustedPayers : 0,
        escrowsCompleted: p.active ? p.profile.escrowsCompleted : 0,
      };
    },
  });

  if (!input.trim()) return { status: "empty" };
  if (value !== input.trim().replace(/^@/, "")) return { status: "loading" };
  if (!looksValid) return { status: "invalid", message: "Enter their .ai name or a 0x address." };
  if (query.isPending) return { status: "loading" };
  if (query.isError) return { status: "error", message: "Couldn't reach the chain to check this recipient." };
  const data = query.data;
  if (data?.status === "ok" && me && sameAddress(data.address, me)) return { status: "invalid", message: "That's your own wallet." };
  return data ?? { status: "loading" };
}

// ───────────────────────────── stats, health, quotes ─────────────────────────────

export type Stats = {
  uniqueUsers: number;
  totalActions: number;
  totalUsdVolume: number;
  totalUsdVolumeFormatted: string;
  /** Team wallets excluded (null when the indexer is unavailable). These are the numbers the UI shows. */
  realUsers: number | null;
  publicActions: number | null;
  publicUsdVolume: number | null;
};

export function useStats() {
  const { cfg } = useApp();
  return useQuery({
    queryKey: ["stats", cfg.hub],
    enabled: !!cfg.hub,
    refetchInterval: 15_000,
    retry: 0,
    queryFn: async (): Promise<Stats> => {
      const res = await fetch("/api/stats", { cache: "no-store" });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error ?? "stats unavailable");
      return json as Stats;
    },
  });
}

export function useChainHealth() {
  const { cfg, publicClient } = useApp();
  return useQuery({
    queryKey: ["health", cfg.chainId, cfg.rpcUrl, cfg.hub],
    retry: 0,
    refetchInterval: (q) => (q.state.data?.reachable && q.state.data.hubDeployed ? 60_000 : 8_000),
    queryFn: async () => {
      try {
        const chainId = await publicClient.getChainId();
        const code = cfg.hub ? await publicClient.getCode({ address: cfg.hub }) : undefined;
        return { reachable: true, chainId, hubDeployed: !!code && code !== "0x" };
      } catch {
        return { reachable: false, chainId: null, hubDeployed: false };
      }
    },
  });
}

export type QuoteParams = {
  fiat: Fiat;
  amount: string;
  token: TokenKind;
  action: "pay" | "escrow" | "split";
  shares?: number;
};

export type Quote = {
  ok: true;
  fiat: Fiat;
  fiatAmountMinor: string;
  fiatAmountFormatted: string;
  fiatCurrencyHex: Hex;
  tokenAmountWei: string;
  tokenAmountFormatted: string;
  usdValueFormatted: string;
  shares?: number;
  totalFiatMinor?: string;
  splitSummary?: string;
  token: Coin;
  tokenSymbol: string;
  tokenAddress: Address | null;
  /** hub.allowedToken for this coin: false means "Quote Ready (Enable on Hub)" and paying would revert. */
  tokenAllowed: boolean | null;
  usdPrice: number;
  rates: {
    fiatPerUsd: number;
    fxSource: string;
    coinUsd: number;
    coinSpotUsd: number | null;
    nativeUsd: number | null;
    priceSource: string | null;
    fallback: boolean;
    /** When the oldest of the FX rate and coin price was read (ISO time). */
    fetchedAt?: string;
  };
  warnings: string[];
};

/** Always hits the API (never a cached/placeholder value): used right before signing. */
export async function fetchQuote(p: QuoteParams, signal?: AbortSignal): Promise<Quote> {
  const q = new URLSearchParams({ fiat: p.fiat, amount: p.amount, token: p.token, action: p.action });
  if (p.shares) q.set("shares", String(p.shares));
  const res = await fetch(`/api/quote?${q.toString()}`, { signal, cache: "no-store" });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error ?? "Quote unavailable");
  return json as Quote;
}

/** Live conversion for display (debounced, refreshed every 30 s). */
export function useQuote(p: QuoteParams | null) {
  const params = useDebounced(p, 300);
  return useQuery({
    queryKey: ["quote", params],
    enabled: !!params,
    placeholderData: keepPreviousData,
    staleTime: 20_000,
    refetchInterval: 30_000,
    retry: 0,
    queryFn: ({ signal }) => fetchQuote(params as QuoteParams, signal),
  });
}

// ───────────────────────────── transactions ─────────────────────────────

export type TxPhase = "idle" | "simulating" | "wallet" | "pending" | "success" | "error";
export type TxState = { phase: TxPhase; step: number; total: number; label: string; hash: Hex | null; error: string | null };
const IDLE: TxState = { phase: "idle", step: 0, total: 0, label: "", hash: null, error: null };

/**
 * Runs one or more steps (e.g. token approve → hub call): simulate with eth_call (decoded revert reasons), ask the
 * wallet to send, wait for the receipt, then refresh every hub query. Payments pass a `summary`: the Touch ID / PIN
 * gate must confirm it on this device before anything is simulated or sent. Non-payment actions pass null.
 */
export function useTxRunner() {
  const { cfg, publicClient } = useApp();
  const { address } = useConnection();
  const { mutateAsync } = useSendTransaction();
  const { authorize } = useAuthGate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [state, setState] = useState<TxState>(IDLE);

  const run = useCallback(
    async (steps: TxStep[], summary: PaymentSummary | null): Promise<{ hash: Hex; receipt: TransactionReceipt } | null> => {
      if (!address) {
        toast({ kind: "info", title: "Connect a wallet first" });
        return null;
      }
      if (summary && !(await authorize(summary))) {
        toast({ kind: "info", title: "Payment not authorized", body: "Nothing was signed or sent." });
        return null;
      }
      let last: { hash: Hex; receipt: TransactionReceipt } | null = null;
      try {
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i];
          setState({ phase: "simulating", step: i + 1, total: steps.length, label: s.label, hash: null, error: null });
          await publicClient.call({ account: address, to: s.to, data: s.data, value: s.value });
          setState((st) => ({ ...st, phase: "wallet" }));
          const hash = await mutateAsync({ to: s.to, data: s.data, value: s.value, chainId: cfg.chainId });
          setState((st) => ({ ...st, phase: "pending", hash }));
          const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: 180_000 });
          if (receipt.status !== "success") throw new Error("The transaction reverted on-chain.");
          last = { hash, receipt };
        }
        setState((st) => ({ ...st, phase: "success" }));
        if (steps.some((s) => s.label === "Activate profile")) track("profile_activated", { address, chainId: cfg.chainId });
        if (summary && last) {
          track("first_tx_sent", { address, chainId: cfg.chainId });
          // The feedback prompt opens once, after a wallet's first real transaction.
          window.dispatchEvent(new CustomEvent("ap:first-tx", { detail: { hash: last.hash, address } }));
        }
        return last;
      } catch (error) {
        const message = describeTxError(error);
        setState((st) => ({ ...st, phase: "error", error: message }));
        toast(isUserRejection(error) ? { kind: "info", title: "Cancelled", body: message } : { kind: "error", title: "Transaction failed", body: message });
        return null;
      } finally {
        void queryClient.invalidateQueries({ queryKey: ["hub"] });
        void queryClient.invalidateQueries({ queryKey: ["stats"] });
      }
    },
    [address, authorize, cfg.chainId, mutateAsync, publicClient, queryClient, toast],
  );

  const reset = useCallback(() => setState(IDLE), []);
  const busy = state.phase === "simulating" || state.phase === "wallet" || state.phase === "pending";
  return { state, run, reset, busy };
}

export function txPhaseLabel(s: TxState): string {
  const prefix = s.total > 1 ? `Step ${s.step}/${s.total} · ` : "";
  switch (s.phase) {
    case "simulating":
      return `${prefix}Checking ${s.label.toLowerCase()}…`;
    case "wallet":
      return `${prefix}Confirm in your wallet…`;
    case "pending":
      return `${prefix}Waiting for confirmation…`;
    default:
      return "";
  }
}

/** Current allowance of `owner` for the hub on an ERC-20 coin (null if unknown, or for the native coin). */
export async function readTokenAllowance(client: PublicClient, cfg: AppConfig, token: Address | null, owner: Address): Promise<bigint | null> {
  if (!token || token === zeroAddress || !cfg.hub) return null;
  try {
    return await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, cfg.hub],
    });
  } catch {
    return null;
  }
}

export type CoinStatus = {
  coin: Coin;
  label: string;
  name: string;
  address: Address | null;
  allowed: boolean | null;
  usdPrice: number | null;
  fallback: boolean;
};

/** Every settlement coin with its hub allowlist status and live USD price (refreshed each minute). */
export function useCoins() {
  return useQuery({
    queryKey: ["coins"],
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async (): Promise<CoinStatus[]> => {
      const res = await fetch("/api/coins", { cache: "no-store" });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error ?? "Coins unavailable");
      return json.coins as CoinStatus[];
    },
  });
}

// ───────────────────────────── escrows + splits ─────────────────────────────

export type EscrowRow = {
  id: bigint;
  payer: Address;
  payee: Address;
  token: Address;
  amount: bigint;
  deadline: number;
  fiat: Fiat | null;
  fiatMinor: bigint;
  memo: string;
  role: "payer" | "payee";
  /** Releasing raises the payee's trust score (first release from this payer to this payee). */
  firstRelease: boolean;
};

const ESCROW_SCAN_WINDOW = 250n;

async function memoLogs<T>(load: (fromBlock: bigint) => Promise<T[]>, client: PublicClient, cfg: AppConfig): Promise<T[]> {
  try {
    return await load(BigInt(cfg.deployBlock || "0"));
  } catch {
    try {
      const latest = await client.getBlockNumber();
      return await load(latest > 49_999n ? latest - 49_999n : 0n);
    } catch {
      return [];
    }
  }
}

/** Open escrows where the connected wallet is payer or payee (scans the most recent escrow ids). */
export function useMyEscrows() {
  const { cfg, publicClient } = useApp();
  const { address } = useConnection();
  return useQuery({
    queryKey: ["hub", "escrows", cfg.hub, address],
    enabled: !!cfg.hub && !!address,
    queryFn: async (): Promise<EscrowRow[]> => {
      const hub = cfg.hub as Address;
      const me = address as Address;
      const next = await publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "nextEscrowId" });
      const ids: bigint[] = [];
      for (let id = next; id > 0n && next - id < ESCROW_SCAN_WINDOW; id--) ids.push(id - 1n);
      const all = await Promise.all(
        ids.map((id) => publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "getEscrow", args: [id] })),
      );
      const mine = all
        .map((e, i) => ({ e, id: ids[i] }))
        .filter(({ e }) => e.status === 1 && (sameAddress(e.payer, me) || sameAddress(e.payee, me)));
      if (!mine.length) return [];

      const releasedBefore = await Promise.all(
        mine.map(({ e }) =>
          sameAddress(e.payer, me)
            ? publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "hasReleasedTo", args: [me, e.payee] })
            : Promise.resolve(true),
        ),
      );
      const logs = await memoLogs(
        (fromBlock) =>
          publicClient.getContractEvents({
            address: hub,
            abi: agentPayHubAbi,
            eventName: "EscrowCreated",
            args: { id: mine.map((m) => m.id) },
            fromBlock,
            toBlock: "latest",
          }),
        publicClient,
        cfg,
      );
      const memos = new Map(logs.map((l) => [l.args.id?.toString(), l.args.memo ?? ""]));
      return mine
        .map(({ e, id }, i) => ({
          id,
          payer: e.payer,
          payee: e.payee,
          token: e.token,
          amount: e.amount,
          deadline: Number(e.deadline),
          fiat: hexToFiat(e.fiatCurrency),
          fiatMinor: e.fiatAmountMinor,
          memo: memos.get(id.toString()) ?? "",
          role: sameAddress(e.payer, me) ? ("payer" as const) : ("payee" as const),
          firstRelease: !releasedBefore[i],
        }))
        .sort((a, b) => a.deadline - b.deadline);
    },
  });
}

export type SplitView = {
  id: bigint;
  creator: Address;
  recipient: Address;
  token: Address;
  shareAmount: bigint;
  totalShares: number;
  sharesPaid: number;
  deadline: number;
  closed: boolean;
  fiat: Fiat | null;
  fiatShareMinor: bigint;
  memo: string;
  recipientLabel: string | null;
  recipientActive: boolean;
  creatorLabel: string | null;
  iPaid: boolean;
};

export function useSplit(id: bigint | null) {
  const { cfg, publicClient } = useApp();
  const { address } = useConnection();
  return useQuery({
    queryKey: ["hub", "split", cfg.hub, id?.toString(), address],
    enabled: !!cfg.hub && id !== null,
    refetchInterval: 10_000,
    queryFn: async (): Promise<SplitView | null> => {
      const hub = cfg.hub as Address;
      const splitId = id as bigint;
      const s = await publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "getSplit", args: [splitId] });
      if (s.creator === zeroAddress) return null;
      const [iPaid, recipient, creator, logs] = await Promise.all([
        address
          ? publicClient.readContract({ address: hub, abi: agentPayHubAbi, functionName: "hasPaidShare", args: [splitId, address] })
          : Promise.resolve(false),
        fetchPublicProfile(publicClient, cfg, s.recipient),
        fetchPublicProfile(publicClient, cfg, s.creator),
        memoLogs(
          (fromBlock) =>
            publicClient.getContractEvents({
              address: hub,
              abi: agentPayHubAbi,
              eventName: "SplitCreated",
              args: { id: splitId },
              fromBlock,
              toBlock: "latest",
            }),
          publicClient,
          cfg,
        ),
      ]);
      return {
        id: splitId,
        creator: s.creator,
        recipient: s.recipient,
        token: s.token,
        shareAmount: s.shareAmount,
        totalShares: s.totalShares,
        sharesPaid: s.sharesPaid,
        deadline: Number(s.deadline),
        closed: s.closed,
        fiat: hexToFiat(s.fiatCurrency),
        fiatShareMinor: s.fiatShareMinor,
        memo: logs[0]?.args.memo ?? "",
        recipientLabel: recipient.active && recipient.handle ? `${recipient.handle}.ai` : null,
        recipientActive: recipient.active,
        creatorLabel: creator.active && creator.handle ? `${creator.handle}.ai` : null,
        iPaid,
      };
    },
  });
}

/** Unix seconds by the chain's clock (latest block time ahead of the wall clock counts), ticking every second. */
export function useChainNow(): number {
  const { publicClient } = useApp();
  const now = useNow(1000);
  const { data: offset } = useQuery({
    queryKey: ["chain-offset"],
    refetchInterval: 15_000,
    retry: 0,
    queryFn: async () => Number((await publicClient.getBlock({ blockTag: "latest" })).timestamp) - Math.floor(Date.now() / 1000),
  });
  return now + Math.max(0, offset ?? 0);
}
