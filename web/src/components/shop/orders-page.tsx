"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Plus, Share2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useApp } from "@/components/app-context";
import { PayCode } from "@/components/pay-code";
import { useToast } from "@/components/toast";
import { Button, Card, CopyButton, Field, inputClass, Pill, Segmented, Skeleton } from "@/components/ui";
import { FIAT_META, FIATS, parseFiatMinor, type Fiat } from "@/lib/fiat";
import { formatDateTime, shortAddress } from "@/lib/format";
import { useSession } from "@/lib/session-client";
import { apiJson, linkUrl, savedGuestOrders } from "@/lib/shop-client";
import { LINK_EXPIRY_HOURS, LINK_NOTE_MAX, type CardPaymentView, type LinkView, type OrderView } from "@/lib/shop-shared";
import { StreetOrdersCard } from "../street/street-orders-card";
import { fiatText, inrText, StatusPill, WalletSignInCard } from "./common";

const EXPIRY_LABEL: Record<number, string> = { 0: "Never", 24: "1 day", 72: "3 days", 168: "1 week", 720: "30 days" };

function useOrigin(): string {
  const { cfg } = useApp();
  const [origin, setOrigin] = useState(cfg.siteUrl ?? "");
  useEffect(() => {
    if (!cfg.siteUrl) setOrigin(window.location.origin);
  }, [cfg.siteUrl]);
  return origin;
}

function CreateLinkForm({ onCreated, walletSignIn }: { onCreated: (l: LinkView) => void; walletSignIn: boolean }) {
  const { cfg } = useApp();
  const toast = useToast();
  const [to, setTo] = useState("");
  const [fiat, setFiat] = useState<Fiat>("INR");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [hours, setHours] = useState<number>(0);
  const minor = parseFiatMinor(amount);
  const create = useMutation({
    mutationFn: () => apiJson<{ link: LinkView }>("/api/links", { body: { to, fiat, amountMinor: minor?.toString(), note, expiresInHours: hours } }),
    onSuccess: (r) => {
      setAmount("");
      setNote("");
      onCreated(r.link);
      toast({ kind: "success", title: "Payment link ready", body: "Share it: anyone can pay it by card, with a wallet or by UPI." });
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't create the link", body: (e as Error).message }),
  });
  return (
    <Card className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-mist-50">Request money</h2>
        <p className="mt-1 text-sm text-mist-400">A link for a fixed amount, paid to your .ai name. Share it on WhatsApp or as a QR code.</p>
      </div>
      <Field
        label="Paid to"
        htmlFor="link-to"
        hint={
          cfg.hub
            ? walletSignIn
              ? "Leave empty to use the wallet you signed in with."
              : "Your .ai name. It must have turned on payments (Profile page, or ask your agent)."
            : walletSignIn
              ? "Leave empty to use the wallet you signed in with, or enter another 0x address."
              : "The 0x wallet address that receives wallet payments. Card payments go to this site's Stripe account."
        }
      >
        <input id="link-to" className={inputClass} placeholder={walletSignIn ? "Your wallet (default)" : cfg.hub ? "yourname.ai" : "0x…"} value={to} onChange={(e) => setTo(e.target.value.trim())} />
      </Field>
      <Segmented label="Currency" value={fiat} onChange={setFiat} options={FIATS.map((f) => ({ value: f, label: `${FIAT_META[f].symbol} ${f}` }))} />
      <Field label="Amount" htmlFor="link-amount">
        <input id="link-amount" inputMode="decimal" className={inputClass} placeholder={`${FIAT_META[fiat].symbol} 0`} value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label="What's it for?" htmlFor="link-note" aside={<span className="text-xs text-mist-500">{Array.from(note).length}/{LINK_NOTE_MAX}</span>}>
        <input id="link-note" className={inputClass} maxLength={LINK_NOTE_MAX} placeholder="Logo design, dinner, rent share…" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Field label="Link expires">
        <Segmented label="Link expires" size="sm" value={String(hours)} onChange={(v) => setHours(Number(v))} options={LINK_EXPIRY_HOURS.map((h) => ({ value: String(h), label: EXPIRY_LABEL[h] }))} />
      </Field>
      <Button size="lg" className="w-full" disabled={!minor || minor < 100n || (!walletSignIn && !to)} loading={create.isPending} onClick={() => create.mutate()}>
        <Plus className="size-5" aria-hidden /> Create payment link
      </Button>
      <p className="text-xs text-mist-500">Wallet payments from a link can only ever go to that address, on-chain. Anyone paying sees exactly who they pay.</p>
    </Card>
  );
}

function LinkRow({ link, origin, onClose }: { link: LinkView; origin: string; onClose: (id: string) => void }) {
  const url = linkUrl(origin, link.id);
  const [qr, setQr] = useState(false);
  const share = async () => {
    try {
      await navigator.share({ title: "Payment request", text: `Pay ${fiatText(link.fiat, link.amountMinor)}${link.note ? ` for ${link.note}` : ""}`, url });
    } catch {
      /* cancelled or not supported: Copy is next to it */
    }
  };
  return (
    <li className="space-y-3 border-t border-white/[0.06] py-4 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="tabular text-base font-semibold text-mist-50">{fiatText(link.fiat, link.amountMinor)}</span>
        <span className="min-w-0 flex-1 truncate text-sm text-mist-300">{link.note || "No note"}</span>
        <Pill tone={link.status === "open" ? "pulse" : "neutral"}>{link.status === "open" ? "Open" : "Closed"}</Pill>
      </div>
      <p className="text-xs text-mist-500">
        Paid {link.paidCount} time{link.paidCount === 1 ? "" : "s"} · created {formatDateTime(link.createdAt / 1000)}
        {link.expiresAt ? ` · expires ${formatDateTime(link.expiresAt / 1000)}` : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={url} label="Copy link" />
        <Button variant="secondary" size="sm" onClick={() => void share()}>
          <Share2 className="size-4" aria-hidden /> Share
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setQr((v) => !v)}>
          {qr ? "Hide QR" : "QR code"}
        </Button>
        <Link href={`/l/${link.id}`} className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium text-mist-200 hover:bg-white/[0.05]">
          <Link2 className="size-4" aria-hidden /> Open
        </Link>
        {link.status === "open" ? (
          <Button variant="ghost" size="sm" onClick={() => onClose(link.id)}>
            Close link
          </Button>
        ) : null}
      </div>
      {qr ? <PayCode value={url} label={`QR code for the payment link ${url}`} size={176} /> : null}
    </li>
  );
}

function CardPaymentRow({ p, link }: { p: CardPaymentView & { link_id: string }; link?: LinkView }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.06] py-3 first:border-t-0 first:pt-0">
      <span className="tabular text-sm font-semibold text-mist-50">{fiatText(p.currency as LinkView["fiat"], String(p.amount_minor))}</span>
      {p.presentment_currency && p.presentment_currency !== p.currency && p.presentment_minor ? (
        <span className="text-xs text-mist-400">
          paid as {(p.presentment_minor / 100).toFixed(2)} {p.presentment_currency}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-sm text-mist-400">{link?.note || p.link_id}</span>
      {p.payer_country ? <Pill tone="sky">{p.payer_country}</Pill> : null}
      <Pill tone="pulse">Card · paid</Pill>
      <span className="text-xs text-mist-500">{formatDateTime(p.updated_at / 1000)}</span>
    </li>
  );
}

/** A paid Instant Pay card payment (dashboard → Instant Pay → Card): flow instant_pay in Stripe's metadata. */
type InstantCardView = {
  session_id: string;
  recipient: string;
  recipient_label: string | null;
  amount_minor: number;
  currency: string;
  memo: string;
  presentment_minor: number | null;
  presentment_currency: string | null;
  payer_country: string | null;
  updated_at: number;
  flow: "instant_pay";
  direction: "sent" | "received";
};

function InstantCardRow({ p }: { p: InstantCardView }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.06] py-3 first:border-t-0 first:pt-0" data-testid="instant-card-row" data-session={p.session_id}>
      <span className="tabular text-sm font-semibold text-mist-50">{fiatText(p.currency as LinkView["fiat"], String(p.amount_minor))}</span>
      {p.presentment_currency && p.presentment_currency !== p.currency && p.presentment_minor ? (
        <span className="text-xs text-mist-400">
          paid as {(p.presentment_minor / 100).toFixed(2)} {p.presentment_currency}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-sm text-mist-400" title={p.recipient}>
        {p.direction === "sent" ? "To" : "Received on"} {p.recipient_label ?? shortAddress(p.recipient)}
        {p.memo ? ` · ${p.memo}` : ""}
      </span>
      {p.payer_country ? <Pill tone="sky">{p.payer_country}</Pill> : null}
      <Pill tone="neutral">Instant Pay · {p.direction}</Pill>
      <Pill tone="pulse">Card · paid</Pill>
      <span className="text-xs text-mist-500">{formatDateTime(p.updated_at / 1000)}</span>
    </li>
  );
}

function OrderRow({ o, href }: { o: OrderView; href: string }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-white/[0.06] py-3 first:border-t-0 first:pt-0">
      <Link href={href} className="font-mono text-sm font-semibold text-mist-50 underline-offset-2 hover:underline">
        {o.id}
      </Link>
      <span className="tabular text-sm text-mist-300">
        {fiatText(o.fiat, o.amountMinor)}
        {o.fiat !== "INR" ? ` (${inrText(o.amountInrPaise)})` : ""}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm text-mist-400">{o.note}</span>
      <StatusPill status={o.status} />
    </li>
  );
}

/** /orders: your payment links ("Request money"), guest orders made through them, and orders you placed as a guest. */
export function OrdersPage() {
  const { status, user } = useSession();
  const origin = useOrigin();
  const qc = useQueryClient();
  const toast = useToast();
  const signedIn = !!user;
  const mine = useQuery({
    queryKey: ["links-mine"],
    enabled: signedIn,
    queryFn: () => apiJson<{ links: LinkView[]; orders: OrderView[]; cardPayments?: (CardPaymentView & { link_id: string })[] }>("/api/links/mine"),
    refetchInterval: 15_000,
  });
  // Separate request, so the link list above never depends on the Instant Pay table.
  const instantCards = useQuery({
    queryKey: ["instant-card-payments"],
    enabled: signedIn,
    queryFn: () => apiJson<{ payments: InstantCardView[] }>("/api/instant-pay/card-payments").then((r) => r.payments),
    refetchInterval: 15_000,
  });
  const [placed, setPlaced] = useState<{ id: string; key: string }[]>([]);
  useEffect(() => setPlaced(savedGuestOrders()), []);
  const close = useMutation({
    mutationFn: (id: string) => apiJson(`/api/links/${id}/close`, { body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["links-mine"] }),
    onError: (e) => toast({ kind: "error", title: "Couldn't close the link", body: (e as Error).message }),
  });

  const guestPlaced = placed.length ? (
    <Card className="space-y-3">
      <h2 className="text-base font-semibold text-mist-50">Orders you placed without a wallet</h2>
      <ul className="space-y-2">
        {placed.map((p) => (
          <li key={p.id}>
            <Link href={`/order/${p.id}#k=${p.key}`} className="font-mono text-sm text-mist-100 underline-offset-2 hover:underline">
              {p.id}
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  ) : null;

  if (status === "loading") return <Skeleton className="mx-auto h-64 max-w-3xl" />;
  if (!signedIn) {
    return (
      <div className="mx-auto max-w-3xl space-y-5">
        <WalletSignInCard
          title="Orders and payment links"
          body="Sign in (Google, GitHub or a wallet) to request money with a payment link and see the orders paid through it."
          callbackUrl="/orders"
          button="Sign in"
        />
        {guestPlaced}
      </div>
    );
  }
  return (
    <div className="mx-auto grid max-w-5xl gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="min-w-0 space-y-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-mist-50">Orders</h1>
          <p className="mt-1 text-sm text-mist-400">Your payment links and every guest order paid through them.</p>
        </div>
        <Card className="space-y-3">
          <h2 className="text-base font-semibold text-mist-50">Your payment links</h2>
          {mine.isPending ? (
            <Skeleton className="h-24" />
          ) : mine.data?.links.length ? (
            <ul>
              {mine.data.links.map((l) => (
                <LinkRow key={l.id} link={l} origin={origin} onClose={(id) => close.mutate(id)} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-mist-400">No links yet. Create one on the right and share it.</p>
          )}
        </Card>
        <Card className="space-y-3">
          <h2 className="text-base font-semibold text-mist-50">Card payments</h2>
          <p className="text-sm text-mist-400">Paid through Stripe Checkout, confirmed by Stripe&apos;s signed webhook. We keep only the amount and the payer&apos;s country.</p>
          {mine.data?.cardPayments?.length || instantCards.data?.length ? (
            <ul>
              {instantCards.data?.map((p) => <InstantCardRow key={p.session_id} p={p} />)}
              {mine.data?.cardPayments?.map((p) => (
                <CardPaymentRow key={p.session_id} p={p} link={mine.data?.links.find((l) => l.id === p.link_id)} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-mist-500">
              No card payments yet. Pay a wallet by card from Instant Pay on the dashboard, or open one of your links and pay it with a test card, to see one here.
            </p>
          )}
        </Card>
        <Card className="space-y-3">
          <h2 className="text-base font-semibold text-mist-50">Guest orders</h2>
          <p className="text-sm text-mist-400">People without a wallet pay your link through a verified sponsor. You get BNB or USDT on-chain when the sponsor releases the escrow.</p>
          {mine.data?.orders.length ? (
            <ul>
              {mine.data.orders.map((o) => (
                <OrderRow key={o.id} o={o} href={`/order/${o.id}`} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-mist-500">No guest orders yet.</p>
          )}
        </Card>
        <StreetOrdersCard wallet={user?.provider === "wallet"} />
        {guestPlaced}
      </div>
      <div className="min-w-0">
        <CreateLinkForm walletSignIn={user?.provider === "wallet"} onCreated={() => void qc.invalidateQueries({ queryKey: ["links-mine"] })} />
      </div>
    </div>
  );
}
