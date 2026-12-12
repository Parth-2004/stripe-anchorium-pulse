"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowLeft, HandCoins, ScanLine, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getAddress, zeroAddress } from "viem";
import { useConnection } from "wagmi";
import { useApp } from "@/components/app-context";
import type { PaymentSummary } from "@/components/auth-gate-modal";
import { PayCode } from "@/components/pay-code";
import { inrText } from "@/components/shop/common";
import { useToast } from "@/components/toast";
import { Button, Card, CopyButton, Field, inputClass, Pill, Segmented, Skeleton } from "@/components/ui";
import { useDebounced, useNow } from "@/lib/hooks";
import { useSession } from "@/lib/session-client";
import { checkStreetAmount, inrToPaise, parseUpiInput, type StreetToken } from "@/lib/street-checkout-core";
import {
  coinText,
  readCheckoutAllowance,
  streetApi,
  streetCalls,
  useMyStreetOrders,
  useStreetConfig,
  useStreetOrder,
  type LockParams,
  type StreetConfig,
  type StreetOrderView,
  type StreetQuote,
} from "@/lib/street-client";
import { checkoutOf, ClaimableCard, Countdown, NeedsContract, OldContractNote, StreetStatusPill, TxLink, useStreetTx, WalletMatch } from "./common";
import { QrScanner, ScanButton } from "./qr-scanner";

const inr = (paise: number) => inrText(BigInt(paise));
const FEES = [
  { value: "100", label: "1 %" },
  { value: "150", label: "1.5 %" },
  { value: "200", label: "2 %" },
] as const;

function useOrderParam(): [string | null, (id: string | null) => void] {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const read = () => {
      const v = new URLSearchParams(window.location.search).get("order");
      setId(v && /^S[0-9A-F]{16}$/.test(v) ? v : null);
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  const set = useCallback((next: string | null) => {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("order", next);
    else url.searchParams.delete("order");
    window.history.pushState(null, "", url);
    setId(next);
  }, []);
  return [id, set];
}

function useOrigin(): string {
  const { cfg } = useApp();
  const [origin, setOrigin] = useState(cfg.siteUrl ?? "");
  useEffect(() => {
    if (!cfg.siteUrl) setOrigin(window.location.origin);
  }, [cfg.siteUrl]);
  return origin;
}

/** Lock a draft: re-quote it if its 120-second quote ran out, approve USDT if needed, createOrder, then verify-lock. */
function useLock() {
  const { publicClient } = useApp();
  const { address } = useConnection();
  const toast = useToast();
  const tx = useStreetTx();
  const lock = async (order: StreetOrderView, given: LockParams | null | undefined): Promise<boolean> => {
    let params = given ?? order.lock ?? null;
    if (!params || Date.now() / 1000 > order.quoteExpiresAt - 10) {
      try {
        params = (await streetApi.requote(order.id)).lock;
      } catch (e) {
        toast({ kind: "error", title: "Couldn't refresh the quote", body: (e as Error).message });
        return false;
      }
    }
    const isNative = params.token.toLowerCase() === zeroAddress;
    const allowance = !isNative && address ? await readCheckoutAllowance(publicClient, getAddress(params.token), address, getAddress(params.checkout)) : null;
    const summary: PaymentSummary = {
      action: "Street Pay",
      recipient: `${order.shop?.name ?? "UPI shop"} ${order.shop?.upiMasked ?? ""} · paid by a helper over UPI`.trim(),
      fiatTotal: inr(order.amountInrPaise + order.feeInrPaise),
      fiatDetail: `${inr(order.amountInrPaise)} to the shop + ${inr(order.feeInrPaise)} helper fee`,
      coin: coinText(params.totalWei, order.coin),
    };
    return tx.runAndReport(streetCalls.createOrder(params, allowance), (hash) => streetApi.verifyLock(order.id, hash), summary);
  };
  return { lock, tx };
}

function QuoteLines({ q, now }: { q: StreetQuote; now: number }) {
  const left = Math.max(0, q.expiresAt - now);
  return (
    <dl className="space-y-2 text-sm">
      <div className="flex justify-between gap-3">
        <dt className="text-mist-400">You lock</dt>
        <dd className="tabular text-right text-lg font-semibold text-mist-50">{coinText(q.totalWei, q.coin)}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt className="text-mist-400">The shop gets (by UPI)</dt>
        <dd className="tabular text-mist-100">{inr(q.amountPaise)}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt className="text-mist-400">Helper fee ({q.feeBps / 100}%, at least ₹5)</dt>
        <dd className="tabular text-mist-100">
          {inr(q.feePaise)} · {coinText(q.feeWei, q.coin)}
        </dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt className="text-mist-400">Rate</dt>
        <dd className="text-right text-xs text-mist-400">
          $1 = ₹{(Number(q.inrPerUsdE8) / 1e8).toFixed(2)}
          {q.bnbUsdE8 ? ` · 1 BNB = $${(Number(q.bnbUsdE8) / 1e8).toFixed(2)}` : ""} · {q.source}
        </dd>
      </div>
      <p className="rounded-xl bg-pulse-400/[0.08] px-3 py-2 text-xs text-pulse-100">
        A foreign card usually costs {inr(q.cardFeePaise.low)}–{inr(q.cardFeePaise.high)} in fees and markup on this amount (3–8 %). Here: {inr(q.feePaise)}.
      </p>
      <p className="text-xs text-mist-500">{left > 0 ? `Quote valid for ${left}s. It refreshes on its own.` : "Refreshing the quote…"}</p>
    </dl>
  );
}

function Composer({ config, walletAddress, onDraft }: { config: StreetConfig | undefined; walletAddress: string | null; onDraft: (o: StreetOrderView, lock: LockParams) => void }) {
  const toast = useToast();
  const now = useNow(1000);
  const [input, setInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [amount, setAmount] = useState("");
  const [token, setToken] = useState<StreetToken>("USDT");
  const [fee, setFee] = useState<(typeof FEES)[number]["value"]>("150");
  const [area, setArea] = useState("");
  const [creating, setCreating] = useState(false);

  const parsed = useMemo(() => (input.trim() ? parseUpiInput(input) : null), [input]);
  const qrPaise = parsed?.ok ? parsed.value.amountPaise : null;
  const paise = qrPaise ?? inrToPaise(amount);
  const amountError = parsed?.ok && (qrPaise !== null || amount.trim()) ? checkStreetAmount(paise) : null;
  const ready = !!parsed?.ok && paise !== null && !amountError;
  const key = useDebounced(ready ? JSON.stringify({ qr: input.trim(), amountInr: qrPaise === null ? amount.trim() : undefined, feeBps: Number(fee) }) : "", 350);
  const preview = useQuery({
    queryKey: ["street", "preview", key],
    enabled: !!key,
    queryFn: () => streetApi.parse(JSON.parse(key) as { qr: string; amountInr?: string; feeBps: number }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
    retry: 0,
  });
  const quote = ready && key ? preview.data?.quotes?.[token] : undefined;

  const create = async () => {
    setCreating(true);
    try {
      const r = await streetApi.create({ qr: input.trim(), amountInr: qrPaise === null ? amount.trim() : undefined, token, feeBps: Number(fee), area: area.trim() || undefined });
      onDraft(r.order, r.lock);
    } catch (e) {
      toast({ kind: "error", title: "Couldn't start the order", body: (e as Error).message });
    } finally {
      setCreating(false);
    }
  };

  return (
    <Card className="space-y-5">
      <div>
        <h2 className="text-base font-semibold text-mist-50">1 · The shop&apos;s UPI QR</h2>
        <p className="mt-1 text-sm text-mist-400">Scan the QR on the counter, upload a photo of it, or type the shop&apos;s UPI ID.</p>
      </div>
      {scanning ? (
        <QrScanner
          onResult={(text) => {
            setInput(text);
            setScanning(false);
          }}
          onClose={() => setScanning(false)}
        />
      ) : (
        <ScanButton onClick={() => setScanning(true)} />
      )}
      <Field label="UPI QR text or UPI ID" htmlFor="street-upi" hint={parsed && !parsed.ok ? <span className="text-amber-200">{parsed.error}</span> : "Like upi://pay?pa=… or shop@okaxis"}>
        <input id="street-upi" className={inputClass} value={input} onChange={(e) => setInput(e.target.value)} placeholder="shop@okaxis" autoComplete="off" spellCheck={false} />
      </Field>
      {parsed?.ok ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.08] bg-ink-950 px-3 py-2 text-sm">
          <ShieldCheck className="size-4 text-pulse-300" aria-hidden />
          <span className="font-medium text-mist-50">{parsed.value.name ?? "UPI shop"}</span>
          <code className="text-mist-400">{preview.data?.shop.upiMasked ?? "UPI ID read"}</code>
          <span className="text-xs text-mist-500">Only the helper who locks a bond ever sees the full UPI ID.</span>
        </div>
      ) : null}

      <div>
        <h2 className="text-base font-semibold text-mist-50">2 · Amount and coin</h2>
      </div>
      {qrPaise !== null ? (
        <p className="text-sm text-mist-300">
          The QR asks for <span className="tabular font-semibold text-mist-50">{inr(qrPaise)}</span>.
        </p>
      ) : (
        <Field label="Amount in rupees" htmlFor="street-amount" hint={amountError ? <span className="text-amber-200">{amountError}</span> : "₹10 to ₹2,000 per order."}>
          <input id="street-amount" className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="250" autoComplete="off" />
        </Field>
      )}
      {qrPaise !== null && amountError ? <p className="text-sm text-amber-200">{amountError}</p> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Pay with">
          <Segmented
            label="Coin"
            value={token}
            onChange={setToken}
            options={[
              { value: "USDT", label: "USDT" },
              { value: "NATIVE", label: "BNB" },
            ]}
          />
        </Field>
        <Field label="Helper fee">
          <Segmented label="Helper fee" value={fee} onChange={setFee} options={FEES.map((f) => ({ value: f.value, label: f.label }))} />
        </Field>
      </div>
      <Field label="Your area (optional)" htmlFor="street-area" hint="Shown to helpers so someone nearby picks it up. Never the shop's details.">
        <input id="street-area" className={inputClass} value={area} onChange={(e) => setArea(e.target.value)} placeholder="Colaba, Mumbai" maxLength={40} />
      </Field>

      {ready ? (
        preview.isPending ? (
          <Skeleton className="h-36" />
        ) : preview.isError ? (
          <p className="text-sm text-amber-200">{(preview.error as Error).message}</p>
        ) : quote && "error" in quote ? (
          <p className="text-sm text-amber-200">{quote.error}</p>
        ) : quote ? (
          <QuoteLines q={quote} now={now} />
        ) : null
      ) : null}

      {config?.needsContract ? (
        <NeedsContract />
      ) : !walletAddress ? (
        <Link
          href={`/login?callbackUrl=${encodeURIComponent("/street-pay")}`}
          className="flex h-12 w-full items-center justify-center rounded-xl bg-pulse-400 text-[15px] font-semibold text-ink-950 transition-colors hover:bg-pulse-300"
        >
          Sign in with your wallet to lock
        </Link>
      ) : (
        <WalletMatch sessionAddress={walletAddress}>
          <Button size="lg" className="w-full" disabled={!quote || "error" in quote} loading={creating} onClick={() => void create()}>
            {quote && !("error" in quote) ? `Lock ${coinText(quote.totalWei, quote.coin)}` : "Lock crypto"}
          </Button>
        </WalletMatch>
      )}
    </Card>
  );
}

const STEPS = [
  { key: "LOCKED", label: "Crypto locked" },
  { key: "ACCEPTED", label: "Helper bonded" },
  { key: "UPI_PAID", label: "Shop paid by UPI" },
  { key: "SETTLED", label: "Settled" },
] as const;
const ORDER_OF: Record<string, number> = { DRAFT: 0, LOCKED: 1, ACCEPTED: 2, UPI_PAID: 3, DISPUTED: 3, SETTLED: 4 };

function Steps({ status }: { status: string }) {
  const at = ORDER_OF[status] ?? -1;
  return (
    <ol className="grid grid-cols-4 gap-2" aria-label="Order progress">
      {STEPS.map((s, i) => (
        <li key={s.key} className="space-y-1.5">
          <span className={`block h-1.5 rounded-full ${at > i ? "bg-pulse-400" : "bg-white/[0.08]"}`} aria-hidden />
          <span className={`block text-[11px] ${at > i ? "text-mist-100" : "text-mist-500"}`}>{s.label}</span>
        </li>
      ))}
    </ol>
  );
}

function TravelerOrder({ order, config, walletAddress, onLock, locking, lockLabel }: { order: StreetOrderView; config: StreetConfig | undefined; walletAddress: string | null; onLock: () => void; locking: boolean; lockLabel: string }) {
  const now = useNow(1000);
  const origin = useOrigin();
  const tx = useStreetTx();
  // A draft locks in the configured contract (a re-quote rebuilds its lock); a locked order acts on its own contract.
  const checkout = order.status === "DRAFT" ? checkoutOf(config) : checkoutOf(config, order.checkout);
  const id = order.onchainId ? BigInt(order.onchainId) : null;
  const act = (steps: ReturnType<typeof streetCalls.confirm>, settle = false) =>
    void tx.runAndReport(steps, (hash) => (settle ? streetApi.verifySettlement(order.id, hash) : streetApi.sync(order.id, hash)));
  const vendorUrl = order.vendorConfirm ? `${origin}/vendor-confirm/${order.vendorConfirm.token}` : null;
  const busy = tx.busy || locking;

  return (
    <Card className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-mist-500">Street order {order.id}</p>
          <h2 className="mt-1 text-xl font-semibold text-mist-50">
            {inr(order.amountInrPaise)} to {order.shop?.name ?? "the shop"}
          </h2>
          <p className="text-sm text-mist-400">
            {order.shop ? <code>{order.shop.upiMasked}</code> : order.piiPurged ? "Shop details deleted (30 days after the order ended)." : null} · {coinText(BigInt(order.amountWei) + BigInt(order.feeWei), order.coin)} incl.{" "}
            {inr(order.feeInrPaise)} helper fee
          </p>
        </div>
        <StreetStatusPill status={order.status} />
      </div>
      {order.status !== "DRAFT" && order.status !== "EXPIRED" ? <Steps status={order.status} /> : null}
      <OldContractNote order={order} config={config} />

      {order.status === "DRAFT" ? (
        <div className="space-y-3">
          <Countdown label="Quote valid for" deadline={order.quoteExpiresAt} now={now} done="Quote expired: locking re-quotes it first." />
          {config?.needsContract || !checkout ? (
            <NeedsContract />
          ) : (
            <WalletMatch sessionAddress={walletAddress}>
              <Button size="lg" className="w-full" loading={busy} onClick={onLock}>
                {busy && lockLabel ? lockLabel : `Lock ${coinText(BigInt(order.amountWei) + BigInt(order.feeWei), order.coin)}`}
              </Button>
            </WalletMatch>
          )}
          <p className="text-xs text-mist-500">The shop&apos;s UPI ID stays hidden until a verified Agent ID helper locks a bond equal to your amount.</p>
        </div>
      ) : null}

      {order.status === "LOCKED" && checkout && id !== null ? (
        <div className="space-y-3">
          <p className="text-sm text-mist-300">Your crypto is locked in PulseCheckout. A verified helper with an Agent ID picks it up, bonds the same amount and pays the shop by UPI.</p>
          <Countdown label="Helpers can accept for" deadline={order.acceptBy} now={now} done="Nobody accepted in time." />
          <WalletMatch sessionAddress={walletAddress}>
            {now > order.acceptBy ? (
              <Button size="lg" className="w-full" loading={tx.busy} onClick={() => act(streetCalls.expireOrder(checkout, id))}>
                Get my crypto back
              </Button>
            ) : (
              <Button variant="danger" className="w-full" loading={tx.busy} onClick={() => act(streetCalls.cancelOrder(checkout, id))}>
                Cancel and refund
              </Button>
            )}
          </WalletMatch>
        </div>
      ) : null}

      {order.status === "ACCEPTED" && checkout && id !== null ? (
        <div className="space-y-3">
          <p className="text-sm text-mist-300">A helper bonded {coinText(order.bondWei, order.coin)} and is paying the shop by UPI now.</p>
          <Countdown label="UPI payment due in" deadline={order.upiDeadline} now={now} done="The helper missed the 15-minute window." />
          {order.upiDeadline && now > order.upiDeadline ? (
            <WalletMatch sessionAddress={walletAddress}>
              <Button size="lg" className="w-full" loading={tx.busy} onClick={() => act(streetCalls.lapse(checkout, id))}>
                Reopen for another helper (you get 10% of their bond)
              </Button>
            </WalletMatch>
          ) : null}
        </div>
      ) : null}

      {vendorUrl ? (
        <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-ink-950 p-4">
          <h3 className="text-sm font-semibold text-mist-50">Ask the shop to confirm</h3>
          <p className="text-sm text-mist-400">Show this to the shopkeeper. They scan it and tap whether the {inr(order.amountInrPaise)} arrived. No app, no sign-in. Their answer is evidence if anything goes wrong.</p>
          <div className="flex flex-col items-center gap-3 sm:flex-row">
            <PayCode value={vendorUrl} label="QR code for the shop's confirmation page" size={148} />
            <div className="space-y-2 text-sm">
              {order.vendorConfirm?.answer ? (
                <Pill tone={order.vendorConfirm.answer === "RECEIVED" ? "pulse" : "rose"}>{order.vendorConfirm.answer === "RECEIVED" ? "Shop says: received" : "Shop says: not received"}</Pill>
              ) : (
                <Pill tone="neutral">No answer yet</Pill>
              )}
              <CopyButton text={vendorUrl} label="Copy the shop's link" />
            </div>
          </div>
        </div>
      ) : null}

      {order.status === "UPI_PAID" && checkout && id !== null ? (
        <div className="space-y-3">
          <p className="text-sm text-mist-300">
            The helper says they paid the shop{order.utrLast4 ? ` (UTR ending ${order.utrLast4})` : ""}. Check with the shopkeeper, then release.
          </p>
          <Countdown label="Release automatically in" deadline={order.confirmBy} now={now} done="The confirm window passed: anyone can release now." />
          <WalletMatch sessionAddress={walletAddress}>
            {order.confirmBy && now > order.confirmBy ? (
              <Button size="lg" className="w-full" loading={tx.busy} onClick={() => act(streetCalls.finalize(checkout, id), true)}>
                Release now
              </Button>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                <Button size="lg" loading={tx.busy} onClick={() => act(streetCalls.confirm(checkout, id), true)}>
                  The shop got paid · release
                </Button>
                <Button size="lg" variant="danger" disabled={tx.busy} onClick={() => act(streetCalls.dispute(checkout, id))}>
                  Not paid · dispute
                </Button>
              </div>
            )}
          </WalletMatch>
        </div>
      ) : null}

      {order.status === "DISPUTED" && checkout && id !== null ? (
        <div className="space-y-3">
          <p className="text-sm text-mist-300">The arbiter is reviewing the evidence (UTR, the shop&apos;s answer, the timeline). If they rule for you, you get your crypto back plus the helper&apos;s bond.</p>
          <Countdown label="Ruling due within" deadline={order.resolveBy} now={now} done="No ruling in 72 hours: anyone can refund you now (the helper's bond goes back to them)." />
          {order.resolveBy && now > order.resolveBy ? (
            <WalletMatch sessionAddress={walletAddress}>
              <Button size="lg" className="w-full" loading={tx.busy} onClick={() => act(streetCalls.resolveTimeout(checkout, id))}>
                Refund me (72 hours passed)
              </Button>
            </WalletMatch>
          ) : null}
        </div>
      ) : null}

      {order.status === "SETTLED" ? (
        <div className="space-y-2 text-sm text-mist-300">
          <p>Done: the helper got your crypto and their bond back.</p>
          {order.ledger.paymentRecordId ? (
            <p className="text-xs text-mist-400">
              Recorded in Stripe as payment record <code className="text-mist-200">{order.ledger.paymentRecordId}</code> (no UPI ID or UTR sent).
            </p>
          ) : order.ledger.status === "PENDING_RETRY" ? (
            <p className="text-xs text-mist-500">Recording in Stripe… (retries on its own)</p>
          ) : null}
        </div>
      ) : null}
      {order.status === "REFUNDED" || order.status === "NEUTRAL_REFUND" || order.status === "CANCELLED" ? <p className="text-sm text-mist-300">Your crypto went back to your wallet.</p> : null}
      {order.status === "EXPIRED" ? <p className="text-sm text-mist-400">This draft was never locked, so nothing was spent.</p> : null}

      {busy && tx.label ? <p className="text-sm text-mist-300">{tx.label}</p> : null}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <TxLink hash={order.txs.lock} label="Lock" />
        <TxLink hash={order.txs.accept} label="Accept" />
        <TxLink hash={order.txs.paid} label="UPI paid" />
        <TxLink hash={order.txs.dispute} label="Dispute" />
        <TxLink hash={order.txs.settle} label="Settle" />
        <TxLink hash={order.txs.refund} label="Refund" />
        <TxLink hash={order.txs.end} label="Cancel" />
      </div>
    </Card>
  );
}

function OrderTracker({ id, config, walletAddress, pendingLock, onLockStarted }: { id: string; config: StreetConfig | undefined; walletAddress: string | null; pendingLock: LockParams | null; onLockStarted: () => void }) {
  const order = useStreetOrder(id);
  const { lock, tx } = useLock();
  const [started, setStarted] = useState(false);
  const data = order.data;
  // Straight from the composer: open the wallet once, with the quote it just made.
  useEffect(() => {
    if (!pendingLock || started || !data || data.status !== "DRAFT") return;
    setStarted(true);
    onLockStarted();
    void lock(data, pendingLock).then(() => void order.refetch());
  }, [pendingLock, started, data, lock, onLockStarted, order]);
  if (order.isPending) return <Skeleton className="h-72" />;
  if (order.isError || !data) return <Card className="text-sm text-mist-400">{order.isError ? (order.error as Error).message : "Order not found."}</Card>;
  return (
    <TravelerOrder
      order={data}
      config={config}
      walletAddress={walletAddress}
      locking={tx.busy}
      lockLabel={tx.label}
      onLock={() => void lock(data, null).then(() => void order.refetch())}
    />
  );
}

function RecentOrders({ walletAddress, onOpen }: { walletAddress: string | null; onOpen: (id: string) => void }) {
  const mine = useMyStreetOrders(!!walletAddress);
  const rows = (mine.data ?? []).filter((o) => o.role === "traveler").slice(0, 8);
  if (!rows.length) return null;
  return (
    <Card className="space-y-3">
      <h2 className="text-base font-semibold text-mist-50">Your street orders</h2>
      <ul className="divide-y divide-white/[0.06]">
        {rows.map((o) => (
          <li key={o.id}>
            <button type="button" onClick={() => onOpen(o.id)} className="flex w-full items-center justify-between gap-3 py-2.5 text-left">
              <span className="min-w-0">
                <span className="block text-sm font-medium text-mist-50">{inr(o.amountInrPaise)}</span>
                <span className="block font-mono text-xs text-mist-500">{o.id}</span>
              </span>
              <StreetStatusPill status={o.status} />
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function StreetPayPage() {
  const { user } = useSession();
  const config = useStreetConfig();
  const [orderId, setOrderId] = useOrderParam();
  const [pendingLock, setPendingLock] = useState<LockParams | null>(null);
  const walletAddress = user?.provider === "wallet" ? user.address : null;
  const clearPending = useCallback(() => setPendingLock(null), []);

  return (
    <div className="mx-auto grid max-w-5xl gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-5">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-mist-50">
            <ScanLine className="size-6 text-pulse-300" aria-hidden /> Street Pay
          </h1>
          <p className="mt-1 text-sm text-mist-400">Pay any Indian shop&apos;s UPI QR with BNB or USDT. A bonded local helper pays the shop in rupees; your crypto only moves when the shop is paid.</p>
        </div>
        {config.data?.needsContract ? (
          <p className="rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 text-sm text-mist-300">
            PulseCheckout isn&apos;t deployed on this site yet. You can scan QRs and see live quotes; locking turns on once it is.
          </p>
        ) : null}
        {orderId ? (
          <>
            <button type="button" onClick={() => setOrderId(null)} className="inline-flex items-center gap-1.5 text-sm text-mist-400 hover:text-mist-100">
              <ArrowLeft className="size-4" aria-hidden /> New payment
            </button>
            <OrderTracker id={orderId} config={config.data} walletAddress={walletAddress} pendingLock={pendingLock} onLockStarted={clearPending} />
          </>
        ) : (
          <Composer
            config={config.data}
            walletAddress={walletAddress}
            onDraft={(o, lock) => {
              setPendingLock(lock);
              setOrderId(o.id);
            }}
          />
        )}
      </div>
      <div className="min-w-0 space-y-5">
        <Card className="space-y-3 text-sm text-mist-300">
          <h2 className="text-base font-semibold text-mist-50">How it works</h2>
          <ol className="list-decimal space-y-2 pl-4">
            <li>You lock crypto for the exact rupee amount (₹2,000 max) plus a 1–2 % helper fee.</li>
            <li>A helper with a verified Agent ID locks a bond worth the same, then sees the shop&apos;s UPI ID and pays it within 15 minutes.</li>
            <li>You confirm with the shopkeeper and release. If you don&apos;t, it releases after an hour; you can dispute before that.</li>
          </ol>
          <p className="text-xs text-mist-500">On-chain there are only salted hashes of the UPI ID and UTR. The details are encrypted here and deleted 30 days after the order ends.</p>
        </Card>
        <Link href="/helper-desk" className="flex items-center gap-2 rounded-2xl border border-white/[0.08] p-4 text-sm text-mist-200 hover:bg-white/[0.03]">
          <HandCoins className="size-4 text-pulse-300" aria-hidden /> Have UPI and an Agent ID? Earn fees on the Helper Desk.
        </Link>
        <ClaimableCard address={walletAddress} config={config.data} />
        <RecentOrders walletAddress={walletAddress} onOpen={setOrderId} />
      </div>
    </div>
  );
}
