"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { CreditCard, ExternalLink, LoaderCircle, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatFiatMinor, parseFiatMinor, type Fiat } from "@/lib/fiat";
import { utf8Bytes } from "@/lib/format";
import { INSTANT_MIN_MINOR } from "@/lib/instant-card-core";
import { ApiError, apiJson } from "@/lib/shop-client";
import { useDirectTarget } from "./direct-pay-form";
import { AmountField, MemoField } from "./form-parts";
import { usePrefs } from "./prefs";
import { TestCardHint } from "./stripe-test-cards";
import { useToast } from "./toast";
import { Button, Card, Field, Pill, inputClass } from "./ui";

/**
 * Instant Pay by card: pay a wallet by card on Stripe's hosted Checkout, from the dashboard's Instant Pay panel.
 * No wallet signature is involved. The payment counts only when Stripe's signed webhook (or Stripe's API, asked by
 * our server) says it's paid; the return from Checkout only starts the wait. API: web/worker/routes/instant-card.ts.
 */

/** "test" when the Card tile is offered on this deployment, else null (also while loading). */
export function useInstantCardMode(): "test" | null {
  const q = useQuery({
    queryKey: ["instant-card-mode"],
    staleTime: 5 * 60_000,
    retry: 1,
    queryFn: () => apiJson<{ enabled: boolean; mode: "test" | null }>("/api/instant-pay/card"),
  });
  return q.data?.enabled ? q.data.mode : null;
}

/**
 * After a crypto (BNB/USDT) Instant Pay is mined: log it in Stripe's ledger (Payment Records API) in the background.
 * The server verifies the transaction on-chain and reads every amount from it; this only sends the hash. Never blocks
 * or fails the crypto payment, which is final on-chain either way.
 */
export function useLogCryptoInStripe(): (hash: string) => void {
  const toast = useToast();
  return useCallback(
    (hash: string) => {
      const send = () => apiJson<{ recordId: string; usdCents: number }>("/api/instant-pay/crypto-record", { body: { txHash: hash } });
      // The RPC behind the Worker can be a block behind the wallet's: one retry if the receipt isn't there yet.
      void send()
        .catch((e) => (e instanceof ApiError && e.status === 404 ? new Promise((r) => setTimeout(r, 4000)).then(send) : Promise.reject(e)))
        .then((r) =>
          toast({ kind: "success", title: "Logged in Stripe", body: `Payment Record ${r.recordId} ($${(r.usdCents / 100).toFixed(2)}) sits in the Stripe ledger next to card payments.` }),
        )
        .catch((e: unknown) => console.warn("[stripe ledger] crypto payment not logged:", (e as Error).message));
    },
    [toast],
  );
}

export type CardReturn = { session: string | null; cancelled: boolean };

/** Reads the Checkout return (?paid=card&session=cs_… or ?card=cancelled) once, after the page loads. */
export function useCardReturnParams(): CardReturn | null {
  const [ret, setRet] = useState<CardReturn | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = q.get("session");
    if (q.get("paid") === "card" && id && /^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) setRet({ session: id, cancelled: false });
    else if (q.get("card") === "cancelled") setRet({ session: null, cancelled: true });
  }, []);
  return ret;
}

function newAttempt(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function InstantCardPayForm({ testMode }: { testMode: boolean }) {
  const { fiat } = usePrefs();
  const toast = useToast();
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const target = useDirectTarget(to);
  const minor = parseFiatMinor(amount);
  const min = INSTANT_MIN_MINOR[fiat];
  const tooSmall = minor !== null && minor < BigInt(min);
  const ready = target.status === "ok" && minor !== null && !tooSmall && utf8Bytes(memo) <= 64;

  // One idempotency key per attempt: a double click (or a retried request) returns the same Checkout Session. A new
  // key whenever the details change, because Stripe refuses a key reused with different details.
  const attempt = useRef<string>("");
  useEffect(() => {
    attempt.current = newAttempt();
  }, [to, amount, fiat, memo]);

  const start = useMutation({
    mutationFn: () => apiJson<{ url: string; sessionId: string }>("/api/instant-pay/checkout", { body: { to, amount, fiat, memo, attempt: attempt.current } }),
    onSuccess: (r) => window.location.assign(r.url),
    onError: (e) => toast({ kind: "error", title: "Couldn't start the card payment", body: (e as Error).message }),
  });
  const leaving = start.isPending || start.isSuccess;

  let hint: ReactNode = "Any wallet address on BNB Smart Chain (0x…), or a .ai name that has turned on payments.";
  if (target.status === "loading")
    hint = (
      <span className="inline-flex items-center gap-1.5">
        <LoaderCircle className="size-3 animate-spin" aria-hidden /> Checking…
      </span>
    );
  if (target.status === "invalid") hint = <span className="text-rose-300">{target.message}</span>;
  if (target.status === "ok") hint = <span className="text-pulse-200">Paying {target.label} by card ({target.address})</span>;

  const amountText = minor && !tooSmall ? ` ${formatFiatMinor(minor, fiat)}` : "";
  return (
    <div className="space-y-5" data-testid="card-pay">
      <Field label="Send to" htmlFor="card-to" hint={hint}>
        <input id="card-to" className={inputClass} placeholder="0x… or name.ai" value={to} onChange={(e) => setTo(e.target.value)} autoComplete="off" spellCheck={false} />
      </Field>
      <AmountField id="card-amount" value={amount} onChange={setAmount} fiat={fiat}>
        <p className={tooSmall ? "text-xs text-rose-300" : "text-xs text-mist-500"} data-testid="card-amount-note">
          {tooSmall
            ? `The smallest card payment is ${formatFiatMinor(BigInt(min), fiat as Fiat)}.`
            : `Charged in ${fiat} on Stripe's secure checkout. Stripe may show the price in your card's own currency.`}
        </p>
      </AmountField>
      <MemoField id="card-memo" value={memo} onChange={setMemo} placeholder="What's it for? (optional, shown on the checkout page)" />
      {testMode ? <TestCardHint /> : null}
      <Button size="lg" className="w-full" onClick={() => start.mutate()} disabled={!ready || leaving} loading={leaving} data-testid="card-pay-button">
        {leaving ? (
          "Opening Stripe Checkout…"
        ) : (
          <>
            <CreditCard className="size-5" aria-hidden /> Pay{amountText} by card
          </>
        )}
      </Button>
      <p className="text-xs text-mist-500">
        Card, Apple Pay or Google Pay on Stripe&apos;s hosted checkout; Anchorium Pulse never sees your card number. Stripe collects the payment for this wallet and Pulse
        records it against the address. No coins move on-chain, and the payment counts only when Stripe confirms it to our server.
      </p>
    </div>
  );
}

type SessionView = { status: "pending" | "paid" | "failed"; amountMinor: number; currency: Fiat; recipient: string; recipientLabel: string; memo: string; payerCountry: string | null };

/** After Checkout: waits for the server (webhook-backed) to confirm, then shows the result. */
export function InstantCardReturn({ ret, onDismiss }: { ret: CardReturn; onDismiss: () => void }) {
  // Poll every 2 s for up to ~90 s, then offer "Check again".
  const started = useRef(Date.now());
  const POLL_MS = 88_000;
  const q = useQuery({
    queryKey: ["instant-card-session", ret.session],
    enabled: !!ret.session,
    retry: 2,
    queryFn: () => apiJson<{ session: SessionView }>(`/api/instant-pay/session/${ret.session}`).then((r) => r.session),
    refetchInterval: (query) => (query.state.data?.status === "pending" && query.state.dataUpdatedAt - started.current < POLL_MS ? 2000 : false),
  });
  const s = q.data;
  let body: ReactNode;
  if (ret.cancelled) {
    body = <p className="text-sm text-mist-300">Card payment cancelled. Nothing was charged.</p>;
  } else if (q.isError) {
    body = <p className="text-sm text-rose-200">Couldn&apos;t find this card payment. {(q.error as Error).message}</p>;
  } else if (s?.status === "paid") {
    body = (
      <div className="space-y-2" data-testid="card-paid">
        <Pill tone="pulse">✓ Paid by card</Pill>
        <p className="text-sm text-mist-200">
          Stripe confirmed {formatFiatMinor(BigInt(s.amountMinor), s.currency)} to {s.recipientLabel}
          {s.payerCountry ? ` from ${s.payerCountry}` : ""}. A receipt is on its way to your email.
        </p>
        <Link href="/orders" className="inline-flex items-center gap-1 text-[13px] text-pulse-300 underline underline-offset-2">
          See it in Orders → Card payments <ExternalLink className="size-3.5" aria-hidden />
        </Link>
      </div>
    );
  } else if (s?.status === "failed") {
    body = <p className="text-sm text-rose-200" data-testid="card-failed">The card payment didn&apos;t go through (it failed or expired). Nothing was charged.</p>;
  } else if (s && q.dataUpdatedAt - started.current >= POLL_MS) {
    body = (
      <div className="flex flex-wrap items-center gap-3 text-sm text-mist-300">
        Stripe hasn&apos;t confirmed it yet.
        <Button size="sm" variant="secondary" onClick={() => void q.refetch()} loading={q.isFetching}>
          Check again
        </Button>
      </div>
    );
  } else {
    body = (
      <p className="flex items-center gap-2 text-sm text-mist-300" data-testid="card-waiting">
        <LoaderCircle className="size-4 animate-spin text-pulse-300" aria-hidden /> Waiting for Stripe to confirm your card payment…
      </p>
    );
  }
  return (
    <Card className="relative">
      <button type="button" onClick={onDismiss} aria-label="Dismiss" className="absolute right-3 top-3 rounded-lg p-1 text-mist-400 hover:bg-white/[0.05] hover:text-mist-50">
        <X className="size-4" aria-hidden />
      </button>
      <div className="pr-8">{body}</div>
    </Card>
  );
}
