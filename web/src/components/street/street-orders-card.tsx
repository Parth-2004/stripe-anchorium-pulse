"use client";

import Link from "next/link";
import { inrText } from "@/components/shop/common";
import { Card, Skeleton } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { coinText, useMyStreetOrders } from "@/lib/street-client";
import { StreetStatusPill, TxLink } from "./common";

/** /orders: Street Pay orders this wallet locked (traveler) or paid by UPI (helper), with the Stripe ledger record. */
export function StreetOrdersCard({ wallet }: { wallet: boolean }) {
  const mine = useMyStreetOrders(wallet);
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-mist-50">Street payments</h2>
        <Link href="/street-pay" className="text-sm text-pulse-200 underline-offset-2 hover:underline">
          Pay a UPI QR with crypto
        </Link>
      </div>
      <p className="text-sm text-mist-400">Crypto-to-UPI orders. Settled ones are recorded in Stripe as payment records (no UPI ID or UTR).</p>
      {!wallet ? (
        <p className="text-sm text-mist-500">Sign in with a wallet to see your street payments.</p>
      ) : mine.isPending ? (
        <Skeleton className="h-16" />
      ) : mine.data?.length ? (
        <ul className="divide-y divide-white/[0.06]">
          {mine.data.map((o) => (
            <li key={o.id} className="space-y-1 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link href={o.role === "traveler" ? `/street-pay?order=${o.id}` : "/helper-desk"} className="text-sm font-medium text-mist-50 underline-offset-2 hover:underline">
                  {inrText(BigInt(o.amountInrPaise))} · {coinText(BigInt(o.amountWei) + BigInt(o.feeWei), o.coin)}
                </Link>
                <StreetStatusPill status={o.status} />
              </div>
              <p className="text-xs text-mist-500">
                {o.role === "traveler" ? "You paid" : "You helped"} · {formatDateTime(Math.floor(o.createdAt / 1000))} · <span className="font-mono">{o.id}</span>
                {o.ledger.paymentRecordId ? (
                  <>
                    {" "}
                    · Stripe <code className="text-mist-300">{o.ledger.paymentRecordId}</code>
                  </>
                ) : null}
              </p>
              <div className="flex flex-wrap gap-x-4">
                <TxLink hash={o.txs.settle ?? o.txs.refund ?? o.txs.lock} label={o.txs.settle ? "Settled" : o.txs.refund ? "Refund" : "Locked"} />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-mist-500">No street payments yet.</p>
      )}
    </Card>
  );
}
