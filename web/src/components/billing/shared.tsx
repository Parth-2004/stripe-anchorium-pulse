"use client";

import { CheckCircle2, CircleDashed, ExternalLink, XCircle } from "lucide-react";
import { dashboardUrl, formatMoney } from "@/lib/billing-model";
import { cx, Pill } from "../ui";

/** A Stripe object id that links to the object in the Stripe Dashboard (test mode). */
export function StripeId({ id, className }: { id: string | null | undefined; className?: string }) {
  if (!id) return null;
  const url = dashboardUrl(id);
  const text = id.length > 26 ? `${id.slice(0, 14)}…${id.slice(-6)}` : id;
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className={cx("inline-flex items-center gap-1 font-mono text-xs text-pulse-300 hover:text-pulse-200", className)} title={`${id} in the Stripe Dashboard`}>
      {text}
      <ExternalLink className="size-3" aria-hidden />
    </a>
  ) : (
    <span className={cx("font-mono text-xs text-mist-400", className)}>{text}</span>
  );
}

export function Money({ minor, currency, className }: { minor: number | null | undefined; currency: string; className?: string }) {
  if (minor === null || minor === undefined) return <span className={cx("text-mist-600", className)}>–</span>;
  return <span className={cx("tabular", className)}>{formatMoney(minor, currency)}</span>;
}

export function Check({ ok, pending }: { ok: boolean; pending?: boolean }) {
  if (pending) return <CircleDashed className="size-4 text-mist-600" aria-label="Not billed yet" />;
  return ok ? <CheckCircle2 className="size-4 text-pulse-300" aria-label="Matches" /> : <XCircle className="size-4 text-rose-300" aria-label="Mismatch" />;
}

export function InvoiceStatus({ status, outOfBand }: { status: string; outOfBand?: boolean }) {
  if (status === "paid") return <Pill tone="pulse">{outOfBand ? "Paid in crypto" : "Paid"}</Pill>;
  if (status === "open") return <Pill tone="amber">Open</Pill>;
  if (status === "draft") return <Pill>Draft</Pill>;
  if (status === "void" || status === "uncollectible") return <Pill tone="rose">{status}</Pill>;
  return <Pill>{status}</Pill>;
}

export function date(unixS: number | null | undefined): string {
  if (!unixS) return "–";
  return new Date(unixS * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** The Stripe features a screen uses, as small tags. */
export function StripeTags({ tags }: { tags: string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((t) => (
        <span key={t} className="rounded-md border border-white/[0.08] px-2 py-0.5 text-xs text-mist-300">
          {t}
        </span>
      ))}
    </div>
  );
}
