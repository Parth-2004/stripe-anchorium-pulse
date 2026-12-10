"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { CreditCard, HeartHandshake, IndianRupee, Loader2, Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import { useApp } from "@/components/app-context";
import { CoinPicker } from "@/components/form-parts";
import { DirectPayForm } from "@/components/direct-pay-form";
import { InstantPayForm } from "@/components/instant-pay-form";
import { usePrefs } from "@/components/prefs";
import { Message } from "@/components/pages/shell-pages";
import { useToast } from "@/components/toast";
import { Button, Card, CopyButton, Field, inputClass, Pill, Segmented } from "@/components/ui";
import { VerifiedAgentId } from "@/components/trust-badge";
import { formatDateTime, shortAddress } from "@/lib/format";
import { usePathSegment } from "@/lib/session-client";
import { ApiError, apiJson, saveGuestOrder, useLink } from "@/lib/shop-client";
import { BUYER_NAME_MAX, linkMemo, type LinkView, type OrderView } from "@/lib/shop-shared";
import { UPI_REF_RE } from "@/lib/upi";
import { fiatText, inrText, UpiPayBlock } from "./common";

type Tab = "card" | "wallet" | "upi" | "guest";

/** Stripe's public test cards (test mode only: no real money moves). https://docs.stripe.com/testing */
export const TEST_CARDS = [
  { number: "4242 4242 4242 4242", what: "Succeeds" },
  { number: "4000 0027 6000 3184", what: "Asks for 3D Secure, then succeeds" },
  { number: "4000 0000 0000 9995", what: "Declined (insufficient funds)" },
];

function TestCardHint() {
  return (
    <div className="space-y-2 rounded-xl border border-amber-300/30 bg-amber-300/[0.07] p-3 text-sm text-amber-100">
      <p>
        <Pill tone="amber">Test mode</Pill> <span className="ml-1">No real money moves. Use any future expiry, any CVC and any postcode.</span>
      </p>
      <ul className="space-y-1">
        {TEST_CARDS.map((c) => (
          <li key={c.number} className="flex flex-wrap items-center gap-2">
            <span className="tabular font-mono text-mist-50">{c.number}</span>
            <span className="text-xs text-mist-400">{c.what}</span>
            <CopyButton text={c.number.replace(/ /g, "")} label="Copy" />
          </li>
        ))}
      </ul>
    </div>
  );
}

function CardTab({ link }: { link: LinkView }) {
  const toast = useToast();
  const start = useMutation({
    mutationFn: () => apiJson<{ url: string }>(`/api/links/${link.id}/card`, { body: {} }),
    onSuccess: (r) => window.location.assign(r.url),
    onError: (e) => toast({ kind: "error", title: "Couldn't start the card payment", body: (e as Error).message }),
  });
  if (link.invoice)
    return (
      <div className="space-y-4">
        <p className="text-sm text-mist-300">
          This link pays Stripe invoice <span className="text-mist-50">{link.invoice.number ?? link.invoice.id}</span>. Pay it by card, Apple Pay or Google Pay on Stripe&apos;s invoice
          page, or in crypto with the Wallet tab: either way the invoice is marked paid.
        </p>
        {link.invoice.status === "paid" ? (
          <Pill tone="pulse">✓ Invoice paid</Pill>
        ) : link.invoice.hostedUrl ? (
          <>
            {link.cardMode === "test" ? <TestCardHint /> : null}
            <a href={link.invoice.hostedUrl} className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-pulse-400 px-5 text-[15px] font-medium text-ink-950 hover:bg-pulse-300">
              <CreditCard className="size-5" aria-hidden /> Pay {fiatText(link.fiat, link.amountMinor)} by card
            </a>
          </>
        ) : null}
      </div>
    );
  return (
    <div className="space-y-4">
      <p className="text-sm text-mist-300">
        Pay by card, Apple Pay or Google Pay on Stripe&apos;s secure checkout, from any country. Stripe shows the price in your own currency where it can.
      </p>
      {link.cardMode === "test" ? <TestCardHint /> : null}
      <Button size="lg" className="w-full" loading={start.isPending} onClick={() => start.mutate()}>
        <CreditCard className="size-5" aria-hidden /> Pay {fiatText(link.fiat, link.amountMinor)} by card
      </Button>
      <p className="text-xs text-mist-500">Anchorium Pulse never sees your card number. The payment counts only when Stripe confirms it to our server.</p>
    </div>
  );
}

type CardSession = { status: "pending" | "paid" | "failed"; amountMinor: number; currency: string; payerCountry: string | null };

/** After Stripe Checkout sends the payer back (?paid=card&session=cs_…): wait for the server to confirm the payment. */
function useCardReturn(onPaid: () => void) {
  const [session, setSession] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = q.get("session");
    if (q.get("paid") === "card" && id && /^cs_(test|live)_/.test(id)) setSession(id);
  }, []);
  const q = useQuery({
    queryKey: ["card-session", session],
    enabled: !!session,
    queryFn: () => apiJson<{ session: CardSession }>(`/api/stripe/session/${session}`).then((r) => r.session),
    refetchInterval: (query) => (query.state.data?.status === "pending" && query.state.dataUpdateCount < 30 ? 2000 : false),
  });
  const status = q.data?.status;
  useEffect(() => {
    if (status === "paid") onPaid();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);
  if (!session) return null;
  return { status: q.isError ? ("unknown" as const) : (status ?? "pending"), data: q.data };
}

function UpiTab({ link }: { link: LinkView }) {
  const toast = useToast();
  const [ref, setRef] = useState("");
  const [done, setDone] = useState(false);
  const upi = link.upi as { vpa: string; name: string };
  const claim = useMutation({
    mutationFn: () =>
      apiJson("/api/upi/claims", { body: { target: link.owner, amount: (Number(link.amountMinor) / 100).toFixed(2), note: link.note || `Link ${link.id}`, ref } }),
    onSuccess: () => setDone(true),
    onError: (e) => toast({ kind: "error", title: "Couldn't send that", body: (e as Error).message }),
  });
  return (
    <div className="space-y-4">
      <UpiPayBlock vpa={upi.vpa} name={upi.name} paise={link.amountMinor} note={link.note || `Anchorium Pulse ${link.id}`} />
      {done ? (
        <p className="rounded-xl border border-pulse-400/30 bg-pulse-400/[0.08] p-3 text-sm text-pulse-100">
          Thanks. {link.ownerHandle ? `${link.ownerHandle}.ai` : "The owner"} sees your note, marked “confirmed by payer”.
        </p>
      ) : (
        <div className="space-y-3">
          <Field label="Paid? Tell them (optional)" htmlFor="upi-ref" hint="The UPI reference (UTR) from your UPI app helps them find your payment.">
            <input id="upi-ref" className={inputClass} placeholder="12-digit UPI reference" value={ref} onChange={(e) => setRef(e.target.value.trim())} />
          </Field>
          <Button variant="secondary" className="w-full" disabled={!!ref && !UPI_REF_RE.test(ref)} loading={claim.isPending} onClick={() => claim.mutate()}>
            I&apos;ve paid by UPI
          </Button>
        </div>
      )}
      <p className="text-xs text-mist-500">UPI goes bank to bank. It is never counted as an on-chain payment.</p>
    </div>
  );
}

function GuestTab({ link }: { link: LinkView }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const gc = link.guestCheckout as NonNullable<LinkView["guestCheckout"]>;
  const order = useMutation({
    mutationFn: () => apiJson<{ order: OrderView; key: string }>("/api/orders", { body: { linkId: link.id, buyerName: name } }),
    onSuccess: (r) => {
      saveGuestOrder(r.order.id, r.key);
      window.location.assign(`/order/${r.order.id}#k=${r.key}`);
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't start the order", body: e instanceof ApiError ? e.message : "Please try again." }),
  });
  const steps = [
    "A verified sponsor (an Agent ID holder) accepts your order and locks the amount for the seller in on-chain escrow.",
    `You pay the sponsor ${inrText(gc.amountInrPaise)} directly from your UPI app, and type in the UPI reference.`,
    "The sponsor checks their bank and releases the escrow: the seller is paid on-chain. You never need crypto.",
  ];
  return (
    <div className="space-y-4">
      <ol className="space-y-2">
        {steps.map((s, i) => (
          <li key={s} className="flex gap-3 text-sm text-mist-300">
            <span className="grid size-6 shrink-0 place-items-center rounded-full border border-white/[0.12] text-xs text-mist-200">{i + 1}</span>
            {s}
          </li>
        ))}
      </ol>
      <Field label="Your name (optional)" htmlFor="guest-name" hint="Shown to the sponsor and the seller, so they can match your UPI payment.">
        <input id="guest-name" className={inputClass} maxLength={BUYER_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} placeholder="First name" />
      </Field>
      <Button size="lg" className="w-full" loading={order.isPending} onClick={() => order.mutate()}>
        <HeartHandshake className="size-5" aria-hidden /> Pay without a wallet
      </Button>
      <p className="text-xs text-mist-500">
        Anchorium Pulse never handles your money: you pay a person by UPI, they pay the seller on-chain. Up to ₹{gc.capInr.toLocaleString("en-IN")} per order. If
        nobody accepts within 30 minutes, the order expires and nothing happens.
      </p>
    </div>
  );
}

/** /l/<id>: a payment link. Pay with a wallet, by UPI (if the owner opted in), or without a wallet via a sponsor. */
export function LinkPage() {
  const { cfg } = useApp();
  const id = usePathSegment(1);
  const link = useLink(id);
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("card");
  const [paid, setPaid] = useState(false);
  const prefs = usePrefs();
  const cardReturn = useCardReturn(() => void link.refetch());

  if (id === null || link.isPending) {
    return (
      <Card className="mx-auto flex max-w-xl items-center gap-3 text-sm text-mist-300">
        <Loader2 className="size-4 animate-spin text-pulse-300" aria-hidden /> Loading payment link…
      </Card>
    );
  }
  if (link.isError) {
    return link.error instanceof ApiError && link.error.status === 404 ? (
      <Message title="Payment link not found" body="Check the link with the person who sent it." />
    ) : (
      <Message title="Couldn't load this link" body="Please try again in a moment." />
    );
  }
  const l = link.data;
  const name = l.ownerHandle ? `${l.ownerHandle}.ai` : /^0x0{40}$/i.test(l.owner) ? "Anchorium Pulse demo" : shortAddress(l.owner);

  const tabs: { value: Tab; label: React.ReactNode }[] = [];
  if (l.card) tabs.push({ value: "card", label: (<><CreditCard className="size-4" aria-hidden /> Card</>) });
  // A card-only link (the seeded demo links) has no wallet owner: nothing on-chain can be sent to it.
  if (!/^0x0{40}$/i.test(l.owner)) tabs.push({ value: "wallet", label: (<><Wallet className="size-4" aria-hidden /> Wallet</>) });
  if (l.upi && l.fiat === "INR") tabs.push({ value: "upi", label: (<><IndianRupee className="size-4" aria-hidden /> UPI</>) });
  if (l.guestCheckout) tabs.push({ value: "guest", label: (<><HeartHandshake className="size-4" aria-hidden /> No wallet</>) });
  if (!tabs.length) return <Message title="Card payments are switched off" body="This demo link can only be paid by card, which isn't set up on this deployment." />;
  const active = tabs.some((t) => t.value === tab) ? tab : tabs[0].value;

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <Card>
        <div className="flex items-center gap-4">
          <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-pulse-400/[0.14] text-2xl font-semibold text-pulse-200">
            {(l.ownerHandle ?? "#").slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-mist-400">Payment request · pay</p>
            <h1 className="truncate text-xl font-semibold tracking-tight text-mist-50">{name}</h1>
            {l.ownerHandle ? (
              <div className="mt-1">
                <VerifiedAgentId />
              </div>
            ) : null}
          </div>
        </div>
        <div className="mt-5 rounded-2xl border border-white/[0.08] bg-ink-950 p-4">
          <p className="tabular text-3xl font-semibold tracking-tight text-mist-50">{fiatText(l.fiat, l.amountMinor)}</p>
          {l.note ? <p className="mt-1 text-sm text-mist-300">{l.note}</p> : null}
          <p className="mt-2 text-xs text-mist-500">
            {l.status === "open" ? (l.expiresAt ? `Open until ${formatDateTime(l.expiresAt / 1000)}` : "Open") : "This link is closed."}
            {l.paidCount ? ` · paid ${l.paidCount} time${l.paidCount === 1 ? "" : "s"}` : ""}
          </p>
        </div>
      </Card>

      {cardReturn ? (
        <Card>
          {cardReturn.status === "paid" ? (
            <div className="text-sm text-pulse-100">
              <Pill tone="pulse">✓ Paid by card</Pill>
              <span className="ml-2">
                Stripe confirmed your payment of {fiatText(l.fiat, l.amountMinor)} to {name}
                {cardReturn.data?.payerCountry ? ` from ${cardReturn.data.payerCountry}` : ""}. A receipt is on its way to your email.
              </span>
            </div>
          ) : cardReturn.status === "failed" ? (
            <p className="text-sm text-rose-200">The card payment didn&apos;t go through. Nothing was charged. You can try again below.</p>
          ) : (
            <p className="flex items-center gap-2 text-sm text-mist-300">
              <Loader2 className="size-4 animate-spin text-pulse-300" aria-hidden /> Waiting for Stripe to confirm your card payment…
            </p>
          )}
        </Card>
      ) : null}

      {l.status !== "open" ? (
        <Message title="This link is closed" body="Ask the person who sent it for a new one." />
      ) : (
        <Card className="space-y-5">
          {paid ? (
            <div className="rounded-xl border border-pulse-400/30 bg-pulse-400/[0.08] p-3 text-sm text-pulse-100">
              <Pill tone="pulse">✓ Paid on-chain</Pill> <span className="ml-1">{name} has been paid. Share your receipt if you like.</span>
            </div>
          ) : null}
          {tabs.length > 1 ? <Segmented label="How to pay" value={active} onChange={setTab} options={tabs} /> : null}
          {active === "card" ? (
            <CardTab link={l} />
          ) : active === "wallet" && !cfg.hub ? (
            <div className="space-y-5">
              <CoinPicker value={prefs.asset} onChange={prefs.setAsset} label="Pay with" />
              <DirectPayForm
                fixedRecipient={{ address: l.owner as `0x${string}`, label: name }}
                fixed={{ fiat: l.fiat, amountMinor: BigInt(l.amountMinor), memo: linkMemo(l.id, l.note) }}
                onPaid={(hash) => {
                  setPaid(true);
                  apiJson(`/api/links/${l.id}/paid`, { body: { txHash: hash } })
                    .then(() => void link.refetch())
                    .catch(() => toast({ kind: "info", title: "Paid on-chain", body: "The link's counter updates in a moment." }));
                }}
              />
            </div>
          ) : active === "wallet" ? (
            <div className="space-y-5">
              <CoinPicker value={prefs.asset} onChange={prefs.setAsset} label="Pay with" />
              <InstantPayForm
                fixedRecipient={{ address: l.owner as `0x${string}`, handle: l.ownerHandle, trust: 0 }}
                fixed={{ fiat: l.fiat, amountMinor: BigInt(l.amountMinor), memo: linkMemo(l.id, l.note) }}
                onPaid={(hash) => {
                  setPaid(true);
                  apiJson(`/api/links/${l.id}/paid`, { body: { txHash: hash } })
                    .then(() => void link.refetch())
                    .catch(() => toast({ kind: "info", title: "Paid on-chain", body: "The link's counter updates in a moment." }));
                }}
              />
            </div>
          ) : active === "upi" ? (
            <UpiTab link={l} />
          ) : (
            <GuestTab link={l} />
          )}
        </Card>
      )}
    </div>
  );
}
