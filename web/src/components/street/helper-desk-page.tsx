"use client";

import { useQuery } from "@tanstack/react-query";
import { Gavel, HandCoins } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { getAddress, type Address } from "viem";
import { useConnection } from "wagmi";
import { useApp } from "@/components/app-context";
import { UpiPayBlock, WalletSignInCard, inrText } from "@/components/shop/common";
import { useToast } from "@/components/toast";
import { Button, Card, Field, inputClass, Pill, Skeleton } from "@/components/ui";
import { formatDateTime, shortAddress } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { useSession } from "@/lib/session-client";
import { UTR_RE } from "@/lib/street-checkout-core";
import {
  coinText,
  readCheckoutAllowance,
  streetApi,
  streetCalls,
  useDisputes,
  useHelperMe,
  useMyStreetOrders,
  useOpenOrders,
  useStreetConfig,
  type OpenOrder,
  type Reveal,
  type StreetConfig,
  type StreetOrderView,
} from "@/lib/street-client";
import { checkoutOf, ClaimableCard, Countdown, NeedsContract, OldContractNote, StreetStatusPill, TxLink, useStreetTx, WalletMatch } from "./common";

const inr = (paise: number) => inrText(BigInt(paise));

function OpenOrderRow({ o, config, wallet, canAccept }: { o: OpenOrder; config: StreetConfig; wallet: string; canAccept: boolean }) {
  const { publicClient } = useApp();
  const { address } = useConnection();
  const now = useNow(1000);
  const tx = useStreetTx();
  const checkout = checkoutOf(config);
  const accept = async () => {
    if (!checkout || !config.usdt || !o.bondWei) return;
    const usdt = getAddress(config.usdt);
    const allowance = o.token === "USDT" && address ? await readCheckoutAllowance(publicClient, usdt, address, checkout) : null;
    await tx.runAndReport(
      streetCalls.accept(checkout, BigInt(o.onchainId), o.token, usdt, BigInt(o.bondWei), allowance),
      (hash) => streetApi.sync(o.id, hash),
      { action: "Accept a street order (refundable bond)", recipient: "PulseCheckout bond, returned when the order settles", coin: coinText(o.bondWei, o.coin) },
    );
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-semibold text-mist-50">
          Pay {inr(o.amountInrPaise)} by UPI · earn {inr(o.feeInrPaise)}
        </p>
        <p className="text-xs text-mist-400">
          Bond {coinText(o.bondWei, o.coin)} (returned with your pay) {o.area ? `· ${o.area}` : ""}
        </p>
        <Countdown label="Open for" deadline={o.acceptBy} now={now} done="Closed" />
      </div>
      {canAccept && wallet ? (
        <WalletMatch sessionAddress={wallet}>
          <Button size="sm" loading={tx.busy} onClick={() => void accept()}>
            {tx.busy && tx.label ? tx.label : "Accept"}
          </Button>
        </WalletMatch>
      ) : null}
    </li>
  );
}

function UtrForm({ order, checkout }: { order: StreetOrderView; checkout: Address }) {
  const toast = useToast();
  const tx = useStreetTx();
  const [utr, setUtr] = useState("");
  const valid = UTR_RE.test(utr.trim());
  const submit = async () => {
    let hash;
    try {
      hash = (await streetApi.prepareUtr(order.id, utr.trim())).utrHash;
    } catch (e) {
      toast({ kind: "error", title: "Couldn't use that UTR", body: (e as Error).message });
      return;
    }
    await tx.runAndReport(streetCalls.markPaid(checkout, BigInt(order.onchainId as string), hash), (h) => streetApi.confirmUtrTx(order.id, h));
  };
  return (
    <div className="space-y-2">
      <Field label="UTR (12 digits)" htmlFor={`utr-${order.id}`} hint="In your UPI app: open the payment, look for UTR, UPI Ref. No. or Transaction ID. Only a salted hash goes on-chain.">
        <input id={`utr-${order.id}`} className={inputClass} inputMode="numeric" maxLength={12} value={utr} onChange={(e) => setUtr(e.target.value.replace(/\D/g, ""))} placeholder="412345678901" autoComplete="off" />
      </Field>
      <Button className="w-full" disabled={!valid} loading={tx.busy} onClick={() => void submit()}>
        {tx.busy && tx.label ? tx.label : "I paid the shop · mark paid"}
      </Button>
    </div>
  );
}

function HelperJob({ order, config, wallet }: { order: StreetOrderView; config: StreetConfig; wallet: string }) {
  const now = useNow(1000);
  const toast = useToast();
  const tx = useStreetTx();
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [revealing, setRevealing] = useState(false);
  const checkout = checkoutOf(config, order.checkout);
  const id = order.onchainId ? BigInt(order.onchainId) : null;
  const show = async () => {
    setRevealing(true);
    try {
      setReveal(await streetApi.reveal(order.id));
    } catch (e) {
      toast({ kind: "error", title: "Couldn't show the shop's UPI ID", body: (e as Error).message });
    } finally {
      setRevealing(false);
    }
  };
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-mist-50">
          {inr(order.amountInrPaise)} · fee {inr(order.feeInrPaise)} <span className="font-mono text-xs font-normal text-mist-500">{order.id}</span>
        </p>
        <StreetStatusPill status={order.status} />
      </div>
      <OldContractNote order={order} config={config} />
      {order.status === "ACCEPTED" && checkout && id !== null ? (
        <div className="space-y-3">
          <Countdown label="Pay the shop within" deadline={order.upiDeadline} now={now} done="The 15-minute window passed: the traveler can reopen the order (10% of your bond goes to them)." />
          {reveal ? (
            <UpiPayBlock vpa={reveal.upiId} name={reveal.merchantName ?? "the shop"} paise={String(reveal.amountInrPaise)} note={`Pulse ${order.id}`} />
          ) : (
            <Button variant="secondary" className="w-full" loading={revealing} onClick={() => void show()}>
              Show the shop&apos;s UPI ID
            </Button>
          )}
          <UtrForm order={order} checkout={checkout} />
        </div>
      ) : null}
      {order.status === "UPI_PAID" && checkout && id !== null ? (
        <div className="space-y-2">
          <p className="text-sm text-mist-300">Waiting for the traveler to confirm. If they don&apos;t, you can release it yourself when the hour is up.</p>
          <Countdown label="Release possible in" deadline={order.confirmBy} now={now} done="The hour is up." />
          {order.confirmBy && now > order.confirmBy ? (
            <WalletMatch sessionAddress={wallet}>
              <Button className="w-full" loading={tx.busy} onClick={() => void tx.runAndReport(streetCalls.finalize(checkout, id), (h) => streetApi.verifySettlement(order.id, h))}>
                Release my pay and bond
              </Button>
            </WalletMatch>
          ) : null}
        </div>
      ) : null}
      {order.status === "DISPUTED" ? (
        <div className="space-y-1">
          <p className="text-sm text-mist-300">The traveler disputed this payment. The arbiter decides from the UTR, the shop&apos;s answer and the timeline.</p>
          <Countdown label="Ruling due within" deadline={order.resolveBy} now={now} />
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-4">
        <TxLink hash={order.txs.accept} label="Accept" />
        <TxLink hash={order.txs.paid} label="Paid" />
        <TxLink hash={order.txs.settle} label="Settle" />
      </div>
    </li>
  );
}

function DisputeCase({ order, config }: { order: StreetOrderView; config: StreetConfig }) {
  const now = useNow(1000);
  const [open, setOpen] = useState(false);
  const ev = useQuery({ queryKey: ["street", "evidence", order.id], enabled: open, queryFn: () => streetApi.evidence(order.id) });
  const tx = useStreetTx();
  const checkout = checkoutOf(config, order.checkout);
  const id = order.onchainId ? BigInt(order.onchainId) : null;
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-mist-50">
          {inr(order.amountInrPaise)} · {coinText(order.amountWei, order.coin)} <span className="font-mono text-xs font-normal text-mist-500">{order.id}</span>
        </p>
        <Countdown label="Rule within" deadline={order.resolveBy} now={now} />
      </div>
      <Button variant="secondary" size="sm" onClick={() => setOpen((v) => !v)}>
        {open ? "Hide evidence" : "Show evidence"}
      </Button>
      {open ? (
        ev.isPending ? (
          <Skeleton className="h-28" />
        ) : ev.data ? (
          <div className="space-y-2 rounded-xl border border-white/[0.08] bg-ink-950 p-3 text-sm">
            <p className="text-mist-300">
              Traveler <code>{shortAddress(ev.data.order.traveler)}</code> · Helper <code>{shortAddress(ev.data.order.helper)}</code>
              {ev.data.helperRecord ? ` (${ev.data.helperRecord.completedCount} completed, ${ev.data.helperRecord.lostDisputes} lost disputes)` : ""}
            </p>
            <p className="text-mist-300">UTR: {ev.data.utrMasked ?? "—"} · utrHash on-chain matches the one the helper entered</p>
            <p className="text-mist-300">
              Shop&apos;s answer:{" "}
              {ev.data.vendor?.answer ? <Pill tone={ev.data.vendor.answer === "RECEIVED" ? "pulse" : "rose"}>{ev.data.vendor.answer === "RECEIVED" ? "Received" : "Not received"}</Pill> : "none"}
            </p>
            <ol className="space-y-1 text-xs text-mist-400">
              {ev.data.timeline.map((e, i) => (
                <li key={i}>
                  {formatDateTime(Math.floor(e.at / 1000))} · {e.kind}
                  {e.detail ? ` · ${e.detail}` : ""}
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <p className="text-sm text-amber-200">{(ev.error as Error)?.message}</p>
        )
      ) : null}
      {checkout && id !== null ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <Button loading={tx.busy} onClick={() => void tx.runAndReport(streetCalls.resolve(checkout, id, true), (h) => streetApi.verifySettlement(order.id, h))}>
            Helper paid · release to helper
          </Button>
          <Button variant="danger" disabled={tx.busy} onClick={() => void tx.runAndReport(streetCalls.resolve(checkout, id, false), (h) => streetApi.sync(order.id, h))}>
            Not paid · refund traveler + bond
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function HelperDeskPage() {
  const { status, user } = useSession();
  const config = useStreetConfig();
  const wallet = user?.provider === "wallet" ? user.address : null;
  const live = !!config.data && !config.data.needsContract;
  const me = useHelperMe(!!wallet && live);
  const open = useOpenOrders(live);
  const mine = useMyStreetOrders(!!wallet);
  const disputes = useDisputes(!!wallet && live && !!me.data?.arbiter);
  const tx = useStreetTx();
  const checkout = checkoutOf(config.data);

  if (status === "loading" || config.isPending) return <Skeleton className="mx-auto h-64 max-w-3xl" />;
  const jobs = (mine.data ?? []).filter((o) => o.role === "helper");
  const active = jobs.filter((o) => ["ACCEPTED", "UPI_PAID", "DISPUTED"].includes(o.status));
  const canAccept = live && !!me.data?.agentHolder && !!me.data?.registered;

  return (
    <div className="mx-auto grid max-w-5xl gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-5">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-mist-50">
            <HandCoins className="size-6 text-pulse-300" aria-hidden /> Helper Desk
          </h1>
          <p className="mt-1 text-sm text-mist-400">Pay a shop by UPI for a traveler and earn 1–2 % in BNB or USDT. You bond the same amount first; it comes back with your pay.</p>
        </div>
        {!wallet ? (
          <WalletSignInCard title="Sign in with your Agent ID wallet" body="Helpers sign a message with the wallet that holds their Agent ID. That's what unlocks the shop's UPI ID after you bond." callbackUrl="/helper-desk" />
        ) : null}
        {active.length && config.data ? (
          <Card className="space-y-1">
            <h2 className="text-base font-semibold text-mist-50">Your jobs</h2>
            <ul className="divide-y divide-white/[0.06]">
              {active.map((o) => (
                <HelperJob key={o.id} order={o} config={config.data} wallet={wallet as string} />
              ))}
            </ul>
          </Card>
        ) : null}
        <Card className="space-y-2">
          <h2 className="text-base font-semibold text-mist-50">Open orders</h2>
          <p className="text-sm text-mist-400">Amount, coin, fee and area only. The shop&apos;s UPI ID appears after your bond is locked on-chain.</p>
          {!live ? (
            <NeedsContract hint="Accepting turns on once PulseCheckout is deployed here." />
          ) : open.isPending ? (
            <Skeleton className="h-24" />
          ) : open.data?.orders.length ? (
            <ul className="divide-y divide-white/[0.06]">
              {open.data.orders.map((o) => (
                <OpenOrderRow key={o.id} o={o} config={config.data as StreetConfig} wallet={wallet ?? ""} canAccept={canAccept} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-mist-500">No open orders right now. New ones show up here on their own.</p>
          )}
        </Card>
        {me.data?.arbiter && config.data ? (
          <Card className="space-y-1">
            <h2 className="flex items-center gap-2 text-base font-semibold text-mist-50">
              <Gavel className="size-4" aria-hidden /> Disputes (arbiter)
            </h2>
            {disputes.data?.length ? (
              <ul className="divide-y divide-white/[0.06]">
                {disputes.data.map((o) => (
                  <DisputeCase key={o.id} order={o} config={config.data} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-mist-500">No open disputes.</p>
            )}
          </Card>
        ) : null}
      </div>
      <div className="min-w-0 space-y-5">
        {wallet && live ? (
          <Card className="space-y-3 text-sm">
            <h2 className="text-base font-semibold text-mist-50">Your helper status</h2>
            {me.isPending ? (
              <Skeleton className="h-16" />
            ) : !me.data?.agentHolder ? (
              <>
                <p className="text-mist-300">Helpers need an Agent ID on this wallet. It ties your record (completed orders, lost disputes) to you.</p>
                <Link href="/profile" className="inline-flex h-9 items-center rounded-lg border border-white/[0.12] px-3 text-[13px] text-mist-50 hover:bg-white/[0.04]">
                  Get an Agent ID
                </Link>
              </>
            ) : !me.data.registered ? (
              <>
                <p className="text-mist-300">You hold an Agent ID{me.data.handle ? ` (${me.data.handle})` : ""}. Register once to start accepting orders.</p>
                {checkout ? (
                  <WalletMatch sessionAddress={wallet}>
                    <Button className="w-full" loading={tx.busy} onClick={() => void tx.runAndReport(streetCalls.registerHelper(checkout), async () => me.refetch())}>
                      Register as a helper
                    </Button>
                  </WalletMatch>
                ) : null}
              </>
            ) : (
              <dl className="grid grid-cols-2 gap-2">
                <dt className="text-mist-400">Agent ID</dt>
                <dd className="text-right text-mist-100">{me.data.handle || shortAddress(wallet)}</dd>
                <dt className="text-mist-400">Completed</dt>
                <dd className="tabular text-right text-mist-100">{me.data.completedCount}</dd>
                <dt className="text-mist-400">Lost disputes</dt>
                <dd className="tabular text-right text-mist-100">{me.data.lostDisputes}</dd>
              </dl>
            )}
          </Card>
        ) : null}
        <ClaimableCard address={wallet} config={config.data} />
        <Card className="space-y-2 text-sm text-mist-300">
          <h2 className="text-base font-semibold text-mist-50">The rules</h2>
          <ul className="list-disc space-y-1.5 pl-4">
            <li>Pay the shop within 15 minutes of accepting, then enter the 12-digit UTR.</li>
            <li>Miss the window and the order reopens; 10% of your bond goes to the traveler and you can&apos;t take that order again.</li>
            <li>The traveler releases your pay, or it releases itself an hour after you mark it paid.</li>
            <li>Lose a dispute and the traveler gets your bond; it counts against your Agent ID.</li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
