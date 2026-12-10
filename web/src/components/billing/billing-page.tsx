"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, ExternalLink, FileText, Link2, Plus, Receipt, Repeat, Sparkles, Users } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useToast } from "@/components/toast";
import { Button, Card, CopyButton, Field, inputClass, Pill, Segmented, Skeleton } from "@/components/ui";
import { BILLING_CURRENCIES, INVOICE_CURRENCIES, LAUNCH_CREDITS, PAYMENT_FEE, PLAN_FEE, formatMoney, type BillingCurrency, type Plan } from "@/lib/billing-model";
import { useSession } from "@/lib/session-client";
import { apiJson } from "@/lib/shop-client";
import { InvoiceStatus, Money, StripeId, StripeTags, date } from "./shared";

type InvoiceV = { id: string; number: string | null; status: string; currency: string; total: number; created: number; dueDate: number | null; hostedUrl: string | null; pdf: string | null; payments: number; credit: number; paidOutOfBand: boolean; settlement: string | null; lines: { description: string | null; amount: number; quantity: number | null }[]; linkId?: string | null };
type Pro =
  | { subscribed: false }
  | {
      subscribed: true;
      customer: string;
      subscription: { id: string; status: string; plan: Plan | null; currency: string; periodEnd: number; cancelAtPeriodEnd: boolean };
      next: InvoiceV | null;
      paymentsThisPeriod: number;
      credits: { currency: string; value: number } | null;
      invoices: InvoiceV[];
    };
type Client = { customer_id: string; name: string; country: string | null; currency: string };
type Doc = { id: string; kind: "invoice" | "quote" | "retainer"; customer_id: string; link_id: string | null; amount_minor: number; currency: string; title: string; status: string; paid_via: string | null; created_at: number };
type Me = { pro: Pro; clients: Client[]; docs: Doc[]; wallet: string | null };

const COUNTRIES: [string, string][] = [
  ["US", "United States"],
  ["GB", "United Kingdom"],
  ["DE", "Germany"],
  ["FR", "France"],
  ["NL", "Netherlands"],
  ["AE", "United Arab Emirates"],
  ["SG", "Singapore"],
  ["AU", "Australia"],
  ["CA", "Canada"],
  ["JP", "Japan"],
  ["BR", "Brazil"],
  ["IN", "India"],
];

function toMinor(v: string): number | null {
  const m = /^(\d{1,7})(?:\.(\d{0,2}))?$/.exec(v.trim().replace(/,/g, ""));
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0") : null;
}

export function BillingPage() {
  const { status } = useSession();
  if (status === "loading") return <Skeleton className="h-72" />;
  if (status === "unauthenticated")
    return (
      <Card className="mx-auto max-w-xl space-y-3 text-center">
        <h1 className="text-xl font-semibold text-mist-50">Billing</h1>
        <p className="text-sm text-mist-300">Sign in to bill clients abroad by card or crypto, and to manage your Pulse Pro plan. Want to see it first? Open the Billing Lab: no sign-in needed.</p>
        <div className="flex justify-center gap-2">
          <Link href={`/login?callbackUrl=${encodeURIComponent("/billing")}`} className="inline-flex h-11 items-center rounded-xl bg-pulse-400 px-4 text-sm font-medium text-ink-950 hover:bg-pulse-300">
            Sign in
          </Link>
          <Link href="/lab" className="inline-flex h-11 items-center rounded-xl border border-white/[0.12] px-4 text-sm font-medium text-mist-50 hover:bg-white/[0.04]">
            Open the Billing Lab
          </Link>
        </div>
      </Card>
    );
  return <BillingHome />;
}

function BillingHome() {
  const toast = useToast();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["billing-me"], queryFn: () => apiJson<Me>("/api/billing/me") });

  // Back from Stripe Checkout (?pro=cs_…): link the subscription and grant launch credits without waiting for the webhook.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("pro");
    if (!id || !/^cs_(test|live)_/.test(id)) return;
    apiJson<{ status: string; creditGrant: string | null }>(`/api/billing/pro/return/${id}`)
      .then((r) => {
        if (r.status === "complete") toast({ kind: "success", title: "Welcome to Pulse Pro", body: "Your launch credits cover your first 20 settled payments." });
        void qc.invalidateQueries({ queryKey: ["billing-me"] });
      })
      .catch((e) => toast({ kind: "error", title: "Couldn't confirm the subscription", body: (e as Error).message }))
      .finally(() => window.history.replaceState(null, "", "/billing/"));
  }, [qc, toast]);

  return (
    <div className="space-y-8">
      <header className="space-y-3">
        <h1 className="text-[28px] font-semibold text-mist-50">Billing</h1>
        <p className="max-w-3xl text-[15px] leading-relaxed text-mist-300">
          Bill clients anywhere in the world. Every invoice, quote and retainer is a Stripe document your client can pay by card on Stripe, or in USDT or BNB through a Pulse
          link. When a crypto payment confirms on-chain, Pulse marks the Stripe invoice paid, so your books stay in one place.
        </p>
        <StripeTags tags={["Stripe Invoicing", "Quotes", "Subscription Schedules", "Checkout", "Billing meters", "Credit grants", "Invoice previews", "Customer portal"]} />
      </header>
      {me.isPending ? (
        <Skeleton className="h-60" />
      ) : me.isError ? (
        <Card className="text-sm text-rose-200">{(me.error as Error).message}</Card>
      ) : (
        <>
          <ProCard pro={me.data.pro} />
          <ClientsSection me={me.data} />
        </>
      )}
    </div>
  );
}

// ───────────────────────────── Pulse Pro ─────────────────────────────

function ProCard({ pro }: { pro: Pro }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [plan, setPlan] = useState<Plan>("pro");
  const [cur, setCur] = useState<BillingCurrency>("usd");
  const checkout = useMutation({
    mutationFn: () => apiJson<{ url: string }>("/api/billing/pro/checkout", { body: { plan } }),
    onSuccess: (r) => window.location.assign(r.url),
    onError: (e) => toast({ kind: "error", title: "Couldn't open Checkout", body: (e as Error).message }),
  });
  const portal = useMutation({
    mutationFn: () => apiJson<{ url: string }>("/api/billing/pro/portal", { body: {} }),
    onSuccess: (r) => window.location.assign(r.url),
    onError: (e) => toast({ kind: "error", title: "Couldn't open the portal", body: (e as Error).message }),
  });
  const other: Plan = pro.subscribed && pro.subscription.plan === "scale" ? "pro" : "scale";
  const whatIf = useQuery({
    queryKey: ["plan-preview", other],
    enabled: pro.subscribed && pro.subscription.status !== "canceled",
    queryFn: () => apiJson<{ preview: InvoiceV | null }>(`/api/billing/pro/preview/${other}`),
  });
  const switchPlan = useMutation({
    mutationFn: () => apiJson("/api/billing/pro/plan", { body: { plan: other } }),
    onSuccess: () => {
      toast({ kind: "success", title: `Switched to ${other === "scale" ? "Scale" : "Pro"}`, body: "Stripe prorated the change on your next invoice." });
      void qc.invalidateQueries({ queryKey: ["billing-me"] });
      void qc.invalidateQueries({ queryKey: ["plan-preview"] });
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't switch plans", body: (e as Error).message }),
  });

  if (!pro.subscribed)
    return (
      <Card className="space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-mist-50">
              <Sparkles className="size-4 text-pulse-300" aria-hidden /> Pulse Pro
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-mist-400">
              On-chain payments stay free. Pro adds invoices, quotes, retainers and card payments for clients abroad, billed in your currency: a monthly fee plus a small fee
              per payment Pulse settles for you. Your first 20 payments are on us.
            </p>
          </div>
          <Segmented size="sm" label="Show prices in" value={cur} onChange={setCur} options={BILLING_CURRENCIES.map((c) => ({ value: c, label: c.toUpperCase() }))} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {(["pro", "scale"] as Plan[]).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setPlan(p)}
              className={`rounded-2xl border p-4 text-left transition-colors ${plan === p ? "border-pulse-400/60 bg-pulse-400/[0.06]" : "border-white/[0.08] hover:border-white/20"}`}
            >
              <p className="text-sm font-medium text-mist-50">{p === "pro" ? "Pro" : "Scale"}</p>
              <p className="tabular mt-2 text-2xl font-light text-mist-50">
                {formatMoney(PLAN_FEE[p][cur], cur)}
                <span className="text-sm text-mist-500"> / month</span>
              </p>
              <p className="mt-1 text-sm text-mist-400">+ {formatMoney(PAYMENT_FEE[p][cur], cur)} per settled payment</p>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => checkout.mutate()} loading={checkout.isPending}>
            <CreditCard className="size-4" aria-hidden /> Subscribe with Stripe Checkout
          </Button>
          <p className="text-[13px] text-mist-500">
            Checkout shows the price in your local currency. Test card 4242 4242 4242 4242, any future date and CVC. Launch credits: {formatMoney(LAUNCH_CREDITS[cur], cur)}.
          </p>
        </div>
      </Card>
    );

  const s = pro.subscription;
  return (
    <Card className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-mist-50">
            <Sparkles className="size-4 text-pulse-300" aria-hidden /> Pulse {s.plan === "scale" ? "Scale" : "Pro"}
          </h2>
          <p className="mt-1 text-sm text-mist-400">
            Billed in {s.currency.toUpperCase()} · renews {date(s.periodEnd)} · <StripeId id={s.id} />
          </p>
        </div>
        <Pill tone={s.status === "active" ? "pulse" : "amber"}>{s.cancelAtPeriodEnd ? "Ends at period end" : s.status}</Pill>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Settled payments this period" value={String(pro.paymentsThisPeriod)} hint="From the Billing meter" />
        <Stat label="Launch credits left" value={pro.credits ? formatMoney(pro.credits.value, pro.credits.currency) : "–"} hint="Credit grant, metered usage only" />
        <Stat label="Next invoice" value={pro.next ? formatMoney(pro.next.total, pro.next.currency) : "–"} hint="Live invoice preview" />
      </div>
      {whatIf.data?.preview ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] px-4 py-3 text-sm text-mist-300">
          <span>
            Switch to {other === "scale" ? "Scale" : "Pro"} now: your next invoice would be <Money minor={whatIf.data.preview.total} currency={whatIf.data.preview.currency} className="text-mist-50" /> (prorated, from an invoice preview).
          </span>
          <Button size="sm" variant="secondary" onClick={() => switchPlan.mutate()} loading={switchPlan.isPending}>
            Switch to {other === "scale" ? "Scale" : "Pro"}
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => portal.mutate()} loading={portal.isPending}>
          <ExternalLink className="size-4" aria-hidden /> Manage in the Stripe customer portal
        </Button>
      </div>
      {pro.invoices.length ? <InvoiceList invoices={pro.invoices} /> : null}
    </Card>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-white/[0.06] px-4 py-3">
      <p className="text-[13px] text-mist-400">{label}</p>
      <p className="tabular mt-1 text-xl font-light text-mist-50">{value}</p>
      <p className="mt-0.5 text-xs text-mist-500">{hint}</p>
    </div>
  );
}

function InvoiceList({ invoices, onLink }: { invoices: InvoiceV[]; onLink?: (id: string) => void }) {
  return (
    <ul className="divide-y divide-white/[0.05] text-sm">
      {invoices.map((i) => (
        <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div className="min-w-0">
            <p className="text-mist-100">
              {i.number ?? "Invoice"} · <Money minor={i.total} currency={i.currency} />
            </p>
            <p className="text-xs text-mist-500">
              {date(i.created)}
              {i.payments ? ` · ${i.payments} settled payments` : ""}
              {i.settlement ? ` · ${i.settlement}` : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <InvoiceStatus status={i.status} outOfBand={i.paidOutOfBand} />
            {i.hostedUrl ? (
              <a href={i.hostedUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-pulse-300 hover:text-pulse-200">
                Card page <ExternalLink className="size-3" aria-hidden />
              </a>
            ) : null}
            {i.linkId ? (
              <Link href={`/l/${i.linkId}`} className="inline-flex items-center gap-1 text-xs text-pulse-300 hover:text-pulse-200">
                Crypto link <Link2 className="size-3" aria-hidden />
              </Link>
            ) : i.status === "open" && onLink ? (
              <button type="button" onClick={() => onLink(i.id)} className="text-xs text-mist-300 underline-offset-2 hover:text-mist-50 hover:underline">
                Make crypto link
              </button>
            ) : null}
            <StripeId id={i.id} />
          </div>
        </li>
      ))}
    </ul>
  );
}

// ───────────────────────────── clients ─────────────────────────────

function ClientsSection({ me }: { me: Me }) {
  const [adding, setAdding] = useState(me.clients.length === 0);
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-mist-50">
          <Users className="size-4 text-pulse-300" aria-hidden /> Clients abroad
        </h2>
        <Button size="sm" variant="secondary" onClick={() => setAdding((v) => !v)}>
          <Plus className="size-4" aria-hidden /> Add a client
        </Button>
      </div>
      {adding ? <AddClient onDone={() => setAdding(false)} /> : null}
      {me.clients.map((c) => (
        <ClientCard key={c.customer_id} client={c} docs={me.docs.filter((d) => d.customer_id === c.customer_id)} wallet={me.wallet} />
      ))}
      {!me.clients.length && !adding ? <Card className="text-sm text-mist-400">No clients yet.</Card> : null}
    </section>
  );
}

function AddClient({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [country, setCountry] = useState("US");
  const [city, setCity] = useState("");
  const [currency, setCurrency] = useState<string>("usd");
  const add = useMutation({
    mutationFn: () => apiJson("/api/billing/clients", { body: { name, email, country, city, currency } }),
    onSuccess: () => {
      toast({ kind: "success", title: "Client added", body: "They're a Stripe customer now, with their address on every invoice." });
      void qc.invalidateQueries({ queryKey: ["billing-me"] });
      onDone();
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't add the client", body: (e as Error).message }),
  });
  return (
    <Card className="grid gap-4 sm:grid-cols-2">
      <Field label="Client name" htmlFor="c-name">
        <input id="c-name" className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Northwind Studio LLC" />
      </Field>
      <Field label="Billing email" htmlFor="c-email">
        <input id="c-email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ap@northwind.example" />
      </Field>
      <Field label="Country" htmlFor="c-country">
        <select id="c-country" className={inputClass} value={country} onChange={(e) => setCountry(e.target.value)}>
          {COUNTRIES.map(([code, label]) => (
            <option key={code} value={code}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="City" htmlFor="c-city">
        <input id="c-city" className={inputClass} value={city} onChange={(e) => setCity(e.target.value)} placeholder="Austin" />
      </Field>
      <Field label="Invoice currency">
        <Segmented label="Invoice currency" value={currency} onChange={setCurrency} options={INVOICE_CURRENCIES.map((c) => ({ value: c, label: c.toUpperCase() }))} />
      </Field>
      <div className="flex items-end justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button onClick={() => add.mutate()} loading={add.isPending}>
          Add client
        </Button>
      </div>
    </Card>
  );
}

type Mode = null | "invoice" | "quote" | "retainer";

function ClientCard({ client, docs, wallet }: { client: Client; docs: Doc[]; wallet: string | null }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [mode, setMode] = useState<Mode>(null);
  const [payTo, setPayTo] = useState("");
  const invoices = useQuery({ queryKey: ["client-invoices", client.customer_id], queryFn: () => apiJson<{ invoices: InvoiceV[] }>(`/api/billing/clients/${client.customer_id}/invoices`) });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["billing-me"] });
    void qc.invalidateQueries({ queryKey: ["client-invoices", client.customer_id] });
  };
  const makeLink = useMutation({
    mutationFn: (id: string) => apiJson<{ linkId: string }>(`/api/billing/invoices/${id}/link`, { body: { payTo: payTo || undefined } }),
    onSuccess: () => {
      toast({ kind: "success", title: "Crypto link ready", body: "Share it with your client: when it's paid on-chain, the Stripe invoice is marked paid." });
      refresh();
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't make the link", body: (e as Error).message }),
  });
  const accept = useMutation({
    mutationFn: (id: string) => apiJson(`/api/billing/quotes/${id}/accept`, { body: { payTo: payTo || undefined } }),
    onSuccess: () => {
      toast({ kind: "success", title: "Quote accepted", body: "Stripe turned it into an invoice, with a crypto link on it." });
      refresh();
    },
    onError: (e) => toast({ kind: "error", title: "Couldn't accept the quote", body: (e as Error).message }),
  });
  const quotes = docs.filter((d) => d.kind === "quote");
  const retainers = docs.filter((d) => d.kind === "retainer");
  return (
    <Card className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-mist-50">{client.name}</h3>
          <p className="text-sm text-mist-400">
            {client.country} · billed in {client.currency.toUpperCase()} · <StripeId id={client.customer_id} />
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={mode === "invoice" ? "primary" : "secondary"} onClick={() => setMode(mode === "invoice" ? null : "invoice")}>
            <Receipt className="size-4" aria-hidden /> Invoice
          </Button>
          <Button size="sm" variant={mode === "quote" ? "primary" : "secondary"} onClick={() => setMode(mode === "quote" ? null : "quote")}>
            <FileText className="size-4" aria-hidden /> Quote
          </Button>
          <Button size="sm" variant={mode === "retainer" ? "primary" : "secondary"} onClick={() => setMode(mode === "retainer" ? null : "retainer")}>
            <Repeat className="size-4" aria-hidden /> Retainer
          </Button>
        </div>
      </div>
      {!wallet ? (
        <Field label="Get crypto payments at (optional)" htmlFor={`payto-${client.customer_id}`} hint="Your .ai name or 0x wallet. Without it, invoices are card-only. Signing in with your wallet fills this in.">
          <input id={`payto-${client.customer_id}`} className={inputClass} value={payTo} onChange={(e) => setPayTo(e.target.value)} placeholder="yourname.ai or 0x…" />
        </Field>
      ) : null}
      {mode ? <DocForm mode={mode} client={client} payTo={payTo} onDone={() => (setMode(null), refresh())} /> : null}

      {quotes.length ? (
        <div className="space-y-2">
          <p className="text-[13px] text-mist-400">Quotes</p>
          {quotes.map((q) => (
            <div key={q.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] px-3 py-2 text-sm">
              <span className="text-mist-100">
                {q.title} · <Money minor={q.amount_minor} currency={q.currency} />
              </span>
              <div className="flex items-center gap-2">
                <Pill tone={q.status === "accepted" ? "pulse" : "neutral"}>{q.status}</Pill>
                <a href={`/api/billing/quotes/${q.id}/pdf`} target="_blank" rel="noreferrer" className="text-xs text-pulse-300 hover:text-pulse-200">
                  PDF
                </a>
                {q.status === "open" ? (
                  <Button size="sm" variant="secondary" onClick={() => accept.mutate(q.id)} loading={accept.isPending}>
                    Client accepted
                  </Button>
                ) : null}
                <StripeId id={q.id} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {retainers.length ? (
        <div className="space-y-2">
          <p className="text-[13px] text-mist-400">Retainers</p>
          {retainers.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] px-3 py-2 text-sm">
              <span className="text-mist-100">
                {r.title} · <Money minor={r.amount_minor} currency={r.currency} /> / month
              </span>
              <StripeId id={r.id} />
            </div>
          ))}
        </div>
      ) : null}
      <div>
        <p className="text-[13px] text-mist-400">Invoices</p>
        {invoices.isPending ? <Skeleton className="mt-2 h-12" /> : invoices.data?.invoices.length ? <InvoiceList invoices={invoices.data.invoices} onLink={(id) => makeLink.mutate(id)} /> : <p className="mt-1 text-sm text-mist-500">None yet.</p>}
      </div>
    </Card>
  );
}

function DocForm({ mode, client, payTo, onDone }: { mode: Exclude<Mode, null>; client: Client; payTo: string; onDone: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [months, setMonths] = useState("12");
  const [pilotMonths, setPilotMonths] = useState("3");
  const [pilot, setPilot] = useState("");
  const [result, setResult] = useState<{ hostedUrl?: string | null; linkId?: string | null } | null>(null);
  const cur = client.currency;
  const submit = useMutation({
    mutationFn: async () => {
      const minor = toMinor(amount);
      if (!minor) throw new Error("Enter an amount.");
      if (mode === "invoice") return apiJson<{ invoice: InvoiceV; linkId: string | null }>("/api/billing/invoices", { body: { customer: client.customer_id, amountMinor: minor, title, payTo: payTo || undefined } });
      if (mode === "quote") return apiJson("/api/billing/quotes", { body: { customer: client.customer_id, amountMinor: minor, title } });
      const p = Number(pilotMonths) || 0;
      return apiJson("/api/billing/retainers", { body: { customer: client.customer_id, monthlyMinor: minor, months: Number(months), pilotMonths: p, pilotMinor: p ? toMinor(pilot) : undefined, title } });
    },
    onSuccess: (r) => {
      const inv = (r as { invoice?: InvoiceV; linkId?: string | null }).invoice;
      if (inv) setResult({ hostedUrl: inv.hostedUrl, linkId: (r as { linkId?: string | null }).linkId });
      toast({ kind: "success", title: mode === "invoice" ? "Invoice sent" : mode === "quote" ? "Quote ready" : "Retainer scheduled", body: mode === "retainer" ? "Stripe invoices your client every month, by schedule." : undefined });
      if (mode !== "invoice") onDone();
    },
    onError: (e) => toast({ kind: "error", title: "That didn't work", body: (e as Error).message }),
  });
  if (result)
    return (
      <div className="space-y-2 rounded-xl border border-pulse-400/30 bg-pulse-400/[0.04] p-4 text-sm text-mist-200">
        <p className="font-medium text-mist-50">Invoice sent. Your client can pay it either way:</p>
        {result.hostedUrl ? (
          <p className="flex flex-wrap items-center gap-2">
            By card: <a href={result.hostedUrl} target="_blank" rel="noreferrer" className="text-pulse-300 hover:text-pulse-200">Stripe invoice page</a>
            <CopyButton text={result.hostedUrl} label="Copy card link" />
          </p>
        ) : null}
        {result.linkId ? (
          <p className="flex flex-wrap items-center gap-2">
            In crypto: <Link href={`/l/${result.linkId}`} className="text-pulse-300 hover:text-pulse-200">Pulse link</Link>
            <CopyButton text={`${window.location.origin}/l/${result.linkId}`} label="Copy crypto link" />
          </p>
        ) : (
          <p className="text-mist-400">Card only: add your wallet above to also take crypto.</p>
        )}
        <Button size="sm" variant="secondary" onClick={onDone}>
          Done
        </Button>
      </div>
    );
  return (
    <div className="grid gap-4 rounded-xl border border-white/[0.06] p-4 sm:grid-cols-2">
      <Field label={mode === "retainer" ? "Retainer name" : "What for"} htmlFor="d-title">
        <input id="d-title" className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={mode === "retainer" ? "Design retainer" : "Brand identity, phase 1"} />
      </Field>
      <Field label={mode === "retainer" ? `Monthly fee (${cur.toUpperCase()})` : `Amount (${cur.toUpperCase()})`} htmlFor="d-amount">
        <input id="d-amount" inputMode="decimal" className={inputClass} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="1200" />
      </Field>
      {mode === "retainer" ? (
        <>
          <Field label="Total months" htmlFor="d-months">
            <input id="d-months" inputMode="numeric" className={inputClass} value={months} onChange={(e) => setMonths(e.target.value)} />
          </Field>
          <Field label="Pilot months at a lower fee (0 for none)" htmlFor="d-pilot-m">
            <input id="d-pilot-m" inputMode="numeric" className={inputClass} value={pilotMonths} onChange={(e) => setPilotMonths(e.target.value)} />
          </Field>
          {Number(pilotMonths) > 0 ? (
            <Field label={`Pilot fee (${cur.toUpperCase()})`} htmlFor="d-pilot">
              <input id="d-pilot" inputMode="decimal" className={inputClass} value={pilot} onChange={(e) => setPilot(e.target.value)} placeholder="800" />
            </Field>
          ) : null}
        </>
      ) : null}
      <div className="flex items-end justify-end sm:col-span-2">
        <Button onClick={() => submit.mutate()} loading={submit.isPending}>
          {mode === "invoice" ? "Send invoice" : mode === "quote" ? "Create quote" : "Schedule retainer"}
        </Button>
      </div>
    </div>
  );
}
