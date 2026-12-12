"use client";

import { useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useState, type ReactNode } from "react";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { useConnection } from "wagmi";
import { useApp } from "@/components/app-context";
import type { PaymentSummary } from "@/components/auth-gate-modal";
import { useUi } from "@/components/providers";
import { useToast } from "@/components/toast";
import { Button, Card, Pill } from "@/components/ui";
import { sameAddress, shortHash } from "@/lib/format";
import { txPhaseLabel, useTxRunner } from "@/lib/hooks";
import type { TxStep } from "@/lib/hub-calls";
import { ApiError } from "@/lib/shop-client";
import { NEEDS_CONTRACT } from "@/lib/street-checkout-core";
import { coinText, countdown, STREET_STATUS_META, streetCalls, useClaimable, type StreetConfig, type StreetStatus } from "@/lib/street-client";

export function StreetStatusPill({ status }: { status: StreetStatus }) {
  const m = STREET_STATUS_META[status];
  return <Pill tone={m.tone}>{m.label}</Pill>;
}

export function TxLink({ hash, label }: { hash: string | null | undefined; label: string }) {
  const { cfg } = useApp();
  if (!hash) return null;
  const text = `${label} ${shortHash(hash)}`;
  if (!cfg.explorerTxBase) return <span className="font-mono text-xs text-mist-400">{text}</span>;
  return (
    <a href={`${cfg.explorerTxBase}${hash}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-mist-300 underline-offset-2 hover:underline">
      {text} <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

export function Countdown({ label, deadline, now, done }: { label: string; deadline: number | null | undefined; now: number; done?: string }) {
  const left = countdown(deadline, now);
  if (!deadline) return null;
  return (
    <p className="text-sm text-mist-300">
      {left ? (
        <>
          {label} <span className="tabular font-semibold text-mist-50">{left}</span>
        </>
      ) : (
        (done ?? `${label} passed`)
      )}
    </p>
  );
}

/** The lock / accept buttons before PULSE_CHECKOUT_ADDRESS is set: visible, disabled, with the reason. */
export function NeedsContract({ hint }: { hint?: string }) {
  return (
    <div className="space-y-1.5">
      <Button size="lg" className="w-full" disabled>
        {NEEDS_CONTRACT}
      </Button>
      <p className="text-xs text-mist-500">{hint ?? "The contract isn't deployed here yet. Scanning a QR and the live quote work now."}</p>
    </div>
  );
}

/**
 * A street action needs the wallet extension connected to the same wallet the session signed in with (the API checks
 * the signed-in wallet, the contract checks the sender). Renders the fix, or the children when they match.
 */
export function WalletMatch({ sessionAddress, children }: { sessionAddress: string | null | undefined; children: ReactNode }) {
  const { address } = useConnection();
  const { openConnect } = useUi();
  if (!address) {
    return (
      <Button size="lg" className="w-full" onClick={openConnect}>
        Connect your wallet
      </Button>
    );
  }
  if (sessionAddress && !sameAddress(address, sessionAddress)) {
    return (
      <p className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] p-3 text-sm text-amber-100">
        Your wallet app is on a different account than the one you signed in with. Switch it to the signed-in wallet to continue.
      </p>
    );
  }
  return <>{children}</>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends the steps, then tells the API about the transaction (retrying while the Worker's RPC catches up). If the API
 * can't record it, the order still catches up from the chain within a minute (the cron syncs active orders).
 */
export function useStreetTx() {
  const tx = useTxRunner();
  const qc = useQueryClient();
  const toast = useToast();
  const [posting, setPosting] = useState(false);
  const runAndReport = async (steps: TxStep[], report: (hash: Hex) => Promise<unknown>, summary: PaymentSummary | null = null): Promise<boolean> => {
    const r = await tx.run(steps, summary);
    if (!r) return false;
    setPosting(true);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await report(r.hash);
          return true;
        } catch (e) {
          const retry = e instanceof ApiError && (e.status === 404 || e.status === 502 || e.status === 503) && attempt < 5;
          if (!retry) throw e;
          await sleep(2_000);
        }
      }
    } catch (e) {
      toast({ kind: "error", title: "Done on-chain, not recorded here yet", body: `${(e as Error).message} This page catches up with the chain within a minute.` });
      return false;
    } finally {
      setPosting(false);
      void qc.invalidateQueries({ queryKey: ["street"] });
    }
  };
  const busy = tx.busy || posting;
  const label = posting ? "Recording…" : txPhaseLabel(tx.state);
  return { ...tx, busy, label, runAndReport };
}

/**
 * The PulseCheckout to send a transaction to. With an order: only the contract it was locked in, and only while that is
 * the configured one (a redeployed contract numbers orders afresh, and the API refuses the old ones).
 */
export function checkoutOf(cfg: StreetConfig | undefined, orderCheckout?: string | null): Address | null {
  const live = cfg?.contract && isAddress(cfg.contract, { strict: false }) ? getAddress(cfg.contract) : null;
  if (orderCheckout === undefined) return live;
  return live && orderCheckout && orderCheckout.toLowerCase() === live.toLowerCase() ? live : null;
}

/** For an order locked in an earlier PulseCheckout than the configured one. */
export function OldContractNote({ order, config }: { order: { checkout: string | null; onchainId: string | null }; config: StreetConfig | undefined }) {
  if (!order.onchainId || !order.checkout || !config?.contract || order.checkout.toLowerCase() === config.contract.toLowerCase()) return null;
  return <p className="text-xs text-mist-500">This order was locked in an earlier PulseCheckout contract, so it can&apos;t be changed from here.</p>;
}

/** Payouts PulseCheckout couldn't push (pull payments): shown with a Claim button whenever there's something to claim. */
export function ClaimableCard({ address, config }: { address: string | null | undefined; config: StreetConfig | undefined }) {
  const owed = useClaimable(address, !!config?.contract);
  const tx = useStreetTx();
  const checkout = checkoutOf(config);
  if (!owed.data || !checkout || !config?.usdt) return null;
  const rows = [
    { coin: "BNB" as const, token: zeroAddress as Address, wei: BigInt(owed.data.NATIVE) },
    { coin: "USDT" as const, token: getAddress(config.usdt), wei: BigInt(owed.data.USDT) },
  ].filter((r) => r.wei > 0n);
  if (!rows.length) return null;
  return (
    <Card className="space-y-3">
      <h2 className="text-base font-semibold text-mist-50">Ready to claim</h2>
      <p className="text-sm text-mist-400">PulseCheckout couldn&apos;t send these to your wallet automatically, so they wait here for you.</p>
      {rows.map((r) => (
        <div key={r.coin} className="flex items-center justify-between gap-3">
          <span className="tabular font-semibold text-mist-50">{coinText(r.wei, r.coin)}</span>
          <Button size="sm" loading={tx.busy} onClick={() => void tx.runAndReport(streetCalls.claim(checkout, r.token), async () => owed.refetch())}>
            Claim
          </Button>
        </div>
      ))}
    </Card>
  );
}
