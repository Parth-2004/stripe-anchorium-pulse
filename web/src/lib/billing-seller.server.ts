import { db } from "./bindings.server";
import { ensureCatalog, getCatalog, planOf, planPrices, reportPayments, type StripePrice } from "./billing-catalog.server";
import { LAUNCH_CREDITS, PRODUCTS, isBillingCurrency, isInvoiceCurrency, linkFiat, type BillingCurrency, type InvoiceCurrency, type Plan } from "./billing-model";
import type { AppConfig } from "./config-types";
import { createLink, type Creator } from "./shop.server";
import { StripeError, stripe, type List } from "./stripe-client.server";

/**
 * Pulse Pro (the seller is Pulse's customer) and the seller's own billing of clients abroad (invoices, quotes and
 * retainers that the client can pay by card on Stripe or in crypto through a Pulse payment link).
 *
 * D1 only maps a signed-in account to its Stripe objects; amounts and statuses are always read from Stripe.
 */

const now = () => Date.now();

type SubItem = { id: string; quantity?: number; price: StripePrice };
type Subscription = { id: string; status: string; currency: string; customer: string; current_period_start: number; current_period_end: number; cancel_at_period_end: boolean; items: { data: SubItem[] }; metadata: Record<string, string> };
type InvoiceLine = { amount: number; quantity: number | null; description: string | null; price: StripePrice | null; period: { start: number; end: number } };
export type Invoice = {
  id: string;
  number: string | null;
  status: string;
  currency: string;
  total: number;
  amount_paid: number;
  amount_remaining: number;
  created: number;
  due_date: number | null;
  hosted_invoice_url: string | null;
  invoice_pdf: string | null;
  customer: string;
  subscription: string | null;
  paid_out_of_band: boolean;
  metadata: Record<string, string>;
  lines: { data: InvoiceLine[] };
  total_pretax_credit_amounts?: { amount: number; type: string }[] | null;
  status_transitions?: { paid_at: number | null };
};
type CheckoutSession = { id: string; url: string | null; status: string; mode: string; customer: string | null; subscription: string | null; currency: string | null; client_reference_id: string | null; metadata: Record<string, string> | null };

export function meteredCount(inv: { lines: { data: InvoiceLine[] } }): number {
  return inv.lines.data.filter((l) => l.price?.recurring?.usage_type === "metered").reduce((n, l) => n + (l.quantity ?? 0), 0);
}

export function invoiceView(inv: Invoice) {
  return {
    id: inv.id,
    number: inv.number,
    status: inv.status,
    currency: inv.currency,
    total: inv.total,
    amountPaid: inv.amount_paid,
    created: inv.created,
    dueDate: inv.due_date,
    hostedUrl: inv.hosted_invoice_url,
    pdf: inv.invoice_pdf,
    payments: meteredCount(inv),
    credit: (inv.total_pretax_credit_amounts ?? []).filter((c) => c.type === "credit_balance_transaction").reduce((n, c) => n + c.amount, 0),
    paidOutOfBand: inv.paid_out_of_band,
    settlement: inv.metadata?.pulse_settlement ?? null,
    lines: inv.lines.data.map((l) => ({ description: l.description, amount: l.amount, quantity: l.quantity })),
  };
}

// ───────────────────────────── Pulse Pro ─────────────────────────────

type SellerRow = { owner_sub: string; customer_id: string; subscription_id: string | null; plan: string | null; currency: string | null; status: string | null };

async function sellerRow(ownerSub: string): Promise<SellerRow | null> {
  return db().prepare("SELECT * FROM seller_billing WHERE owner_sub = ?1").bind(ownerSub).first<SellerRow>();
}

async function preview(customer: string, subscription: string, extra: Record<string, unknown> = {}): Promise<Invoice | null> {
  try {
    return await stripe.post<Invoice>("/v1/invoices/create_preview", { customer, subscription, ...extra });
  } catch (e) {
    console.error("[billing/preview]", (e as Error).message);
    return null;
  }
}

type CreditSummary = { balances: { available_balance: { monetary?: { currency: string; value: number } | null } }[] };

export async function creditBalance(customer: string): Promise<{ currency: string; value: number } | null> {
  const s = await stripe
    .get<CreditSummary>("/v1/billing/credit_balance_summary", { customer, filter: { type: "applicability_scope", applicability_scope: { price_type: "metered" } } })
    .catch(() => null);
  return s?.balances?.[0]?.available_balance?.monetary ?? null;
}

/** The seller's Pro plan: subscription, next invoice preview (with this period's payments), credits left, invoices. */
export async function proStatus(ownerSub: string) {
  const row = await sellerRow(ownerSub);
  if (!row?.subscription_id) return { subscribed: false as const };
  const sub = await stripe.get<Subscription>(`/v1/subscriptions/${row.subscription_id}`);
  const [next, credits, invoices] = await Promise.all([
    sub.status === "canceled" ? Promise.resolve(null) : preview(row.customer_id, sub.id),
    creditBalance(row.customer_id),
    stripe.get<List<Invoice>>("/v1/invoices", { customer: row.customer_id, limit: 12 }),
  ]);
  return {
    subscribed: true as const,
    customer: row.customer_id,
    subscription: { id: sub.id, status: sub.status, plan: planOf(sub.items.data), currency: sub.currency, periodEnd: sub.current_period_end, cancelAtPeriodEnd: sub.cancel_at_period_end },
    next: next ? invoiceView(next) : null,
    paymentsThisPeriod: next ? meteredCount(next) : 0,
    credits,
    invoices: invoices.data.map(invoiceView),
  };
}

/** Pro signup on Stripe Checkout. Checkout shows the price in the seller's local currency (the prices have currency_options). */
export async function proCheckout(creator: Creator, plan: Plan, siteUrl: string): Promise<string> {
  const { catalog } = await ensureCatalog();
  const { fee, payments } = planPrices(catalog, plan);
  const row = await sellerRow(creator.sub);
  const s = await stripe.post<CheckoutSession>("/v1/checkout/sessions", {
    mode: "subscription",
    customer: row?.customer_id,
    line_items: [{ price: fee.id, quantity: 1 }, { price: payments.id }],
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    allow_promotion_codes: true,
    client_reference_id: creator.sub.slice(0, 200),
    success_url: `${siteUrl}/billing/?pro={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl}/billing/`,
    metadata: { pulse_owner: creator.sub, pulse_plan: plan },
    subscription_data: { description: `Anchorium Pulse ${plan === "scale" ? "Scale" : "Pro"}`, metadata: { pulse_owner: creator.sub, pulse_plan: plan } },
  });
  if (!s.url) throw new Error("Stripe returned no Checkout URL");
  return s.url;
}

/**
 * Called from the webhook (checkout.session.completed) and from the return page: links the subscription to the
 * Pulse account and grants launch credits, once (idempotency key per customer).
 */
export async function completeProCheckout(session: CheckoutSession): Promise<string | null> {
  const owner = session.metadata?.pulse_owner;
  if (!owner || session.mode !== "subscription" || session.status !== "complete" || !session.customer || !session.subscription) return null;
  const sub = await stripe.get<Subscription>(`/v1/subscriptions/${session.subscription}`);
  await db()
    .prepare(
      "INSERT INTO seller_billing (owner_sub, customer_id, subscription_id, plan, currency, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) ON CONFLICT(owner_sub) DO UPDATE SET customer_id = ?2, subscription_id = ?3, plan = ?4, currency = ?5, status = ?6, updated_at = ?7",
    )
    .bind(owner, session.customer, sub.id, planOf(sub.items.data), sub.currency, sub.status, now())
    .run();
  await stripe.post(`/v1/customers/${session.customer}`, { metadata: { pulse_owner: owner } });
  const currency = (isBillingCurrency(sub.currency) ? sub.currency : "usd") as BillingCurrency;
  const g = await stripe.post<{ id: string }>(
    "/v1/billing/credit_grants",
    {
      customer: session.customer,
      name: "Pulse launch credits (20 payments)",
      category: "promotional",
      amount: { type: "monetary", monetary: { currency, value: LAUNCH_CREDITS[currency] } },
      applicability_config: { scope: { price_type: "metered" } },
      metadata: { pulse: "launch" },
    },
    `pulse-launch-credits-${session.customer}`,
  );
  return g.id;
}

export async function proReturn(sessionId: string) {
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) throw new Error("Bad session id");
  const s = await stripe.get<CheckoutSession>(`/v1/checkout/sessions/${sessionId}`);
  const grant = await completeProCheckout(s);
  return { status: s.status, currency: s.currency, creditGrant: grant };
}

/** What switching plan would cost right now: an invoice preview with both items swapped and prorations. */
export async function planChangePreview(ownerSub: string, plan: Plan) {
  const { row, sub, swap } = await planSwap(ownerSub, plan);
  const p = await preview(row.customer_id, sub.id, { subscription_details: { items: swap, proration_behavior: "create_prorations" } });
  return { plan, preview: p ? invoiceView(p) : null };
}

export async function changePlan(ownerSub: string, plan: Plan) {
  const { row, sub, swap } = await planSwap(ownerSub, plan);
  const updated = await stripe.post<Subscription>(`/v1/subscriptions/${sub.id}`, { items: swap, proration_behavior: "create_prorations", metadata: { pulse_plan: plan } });
  await db().prepare("UPDATE seller_billing SET plan = ?2, updated_at = ?3 WHERE owner_sub = ?1").bind(row.owner_sub, plan, now()).run();
  return { plan: planOf(updated.items.data) };
}

async function planSwap(ownerSub: string, plan: Plan) {
  const row = await sellerRow(ownerSub);
  if (!row?.subscription_id) throw new Error("You're not on Pulse Pro yet.");
  const cat = await getCatalog();
  if (!cat) throw new Error("The Pulse Pro catalog isn't set up yet.");
  const sub = await stripe.get<Subscription>(`/v1/subscriptions/${row.subscription_id}`);
  const target = planPrices(cat, plan);
  const swap = sub.items.data.map((i) => ({ id: i.id, price: i.price.recurring?.usage_type === "metered" ? target.payments.id : target.fee.id }));
  return { row, sub, swap };
}

export async function proPortal(ownerSub: string, returnUrl: string): Promise<string> {
  const row = await sellerRow(ownerSub);
  if (!row) throw new Error("You're not on Pulse Pro yet.");
  const s = await stripe.post<{ url: string }>("/v1/billing_portal/sessions", { customer: row.customer_id, return_url: returnUrl });
  return s.url;
}

/**
 * Meters one settled payment for the seller who owns a payment link (card or on-chain). Never throws: metering must
 * not break a payment. `identifier` (the Checkout Session id or the transaction hash) makes it count once.
 */
export async function meterSettledPayment(linkId: string, identifier: string): Promise<void> {
  try {
    const link = await db().prepare("SELECT creator_sub FROM pay_links WHERE id = ?1").bind(linkId).first<{ creator_sub: string | null }>();
    if (!link?.creator_sub) return;
    const row = await sellerRow(link.creator_sub);
    if (!row?.subscription_id || row.status === "canceled") return;
    await reportPayments(row.customer_id, 1, `pay-${identifier}`.slice(0, 100));
  } catch (e) {
    if (!(e instanceof StripeError && /identifier/i.test(e.message))) console.error("[billing/meter]", (e as Error).message);
  }
}

// ───────────────────────────── the seller's clients ─────────────────────────────

type Customer = { id: string; name: string | null; email: string | null; address: { country: string | null } | null; metadata: Record<string, string>; deleted?: boolean };
type ClientRow = { customer_id: string; owner_sub: string; name: string; country: string | null; currency: string; created_at: number };
type DocRow = { id: string; kind: string; owner_sub: string; customer_id: string; link_id: string | null; amount_minor: number; currency: string; title: string; status: string; paid_via: string | null; created_at: number; updated_at: number };

const FOOTER = "Pay by card on this page, or in crypto (USDT or BNB on BNB Smart Chain) with the Pulse link. Billed through Anchorium Pulse.";

function clean(raw: unknown, max: number): string {
  return typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function amountMinor(raw: unknown): number {
  const n = Math.round(Number(raw));
  if (!(Number.isInteger(n) && n >= 100 && n <= 10_000_000)) throw new Error("Enter an amount between 1 and 100,000.");
  return n;
}

async function ownClient(ownerSub: string, customerId: string): Promise<ClientRow> {
  const c = await db().prepare("SELECT * FROM seller_clients WHERE customer_id = ?1 AND owner_sub = ?2").bind(customerId, ownerSub).first<ClientRow>();
  if (!c) throw new Error("That client isn't yours.");
  return c;
}

export async function listClients(ownerSub: string) {
  const clients = await db().prepare("SELECT * FROM seller_clients WHERE owner_sub = ?1 ORDER BY created_at DESC LIMIT 50").bind(ownerSub).all<ClientRow>();
  const docs = await db().prepare("SELECT * FROM seller_docs WHERE owner_sub = ?1 ORDER BY created_at DESC LIMIT 100").bind(ownerSub).all<DocRow>();
  return { clients: clients.results, docs: docs.results };
}

/** A client abroad becomes a Stripe Customer with their address (needed on export invoices) and invoice currency. */
export async function createClient(ownerSub: string, raw: Record<string, unknown>) {
  const name = clean(raw.name, 80);
  const email = clean(raw.email, 120);
  const country = clean(raw.country, 2).toUpperCase();
  const city = clean(raw.city, 60);
  const currency = raw.currency;
  if (name.length < 2) throw new Error("Enter the client's name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter the client's billing email.");
  if (!/^[A-Z]{2}$/.test(country)) throw new Error("Pick the client's country.");
  if (!isInvoiceCurrency(currency)) throw new Error("Pick USD, EUR or INR.");
  const count = await db().prepare("SELECT count(*) AS n FROM seller_clients WHERE owner_sub = ?1").bind(ownerSub).first<{ n: number }>();
  if ((count?.n ?? 0) >= 50) throw new Error("You have 50 clients already.");
  const c = await stripe.post<Customer>("/v1/customers", {
    name,
    email,
    address: { country, city: city || undefined },
    invoice_settings: { footer: FOOTER },
    metadata: { pulse_owner: ownerSub, pulse_role: "client", pulse_currency: currency },
  });
  await db().prepare("INSERT INTO seller_clients (customer_id, owner_sub, name, country, currency, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(c.id, ownerSub, name, country, currency, now()).run();
  return { client: { customer_id: c.id, name, country, currency } };
}

/** Makes the Pulse payment link that pays this document in crypto. Null if the seller has no wallet to be paid at. */
async function cryptoLink(cfg: AppConfig, creator: Creator, payTo: unknown, currency: InvoiceCurrency, amount: number, note: string): Promise<string | null> {
  const to = typeof payTo === "string" && payTo.trim() ? payTo.trim() : creator.wallet;
  if (!to) return null;
  const r = await createLink(cfg, creator, { to, fiat: linkFiat(currency), amountMinor: String(amount), note: note.slice(0, 80), expiresInHours: 720 });
  if (r.status !== 200) throw new Error(String(r.body.error ?? "Couldn't create the crypto payment link"));
  return (r.body.link as { id: string }).id;
}

async function saveDoc(d: Omit<DocRow, "created_at" | "updated_at">): Promise<void> {
  await db()
    .prepare("INSERT OR REPLACE INTO seller_docs (id, kind, owner_sub, customer_id, link_id, amount_minor, currency, title, status, paid_via, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)")
    .bind(d.id, d.kind, d.owner_sub, d.customer_id, d.link_id, d.amount_minor, d.currency, d.title, d.status, d.paid_via, now())
    .run();
}

/**
 * A one-off invoice to a client abroad: a Stripe Invoice (hosted page: card, Apple Pay, Google Pay, Link) plus a Pulse
 * payment link for the same amount (crypto). Whichever the client uses, the Stripe invoice ends up paid.
 */
export async function createClientInvoice(cfg: AppConfig, creator: Creator, siteUrl: string, raw: Record<string, unknown>) {
  const client = await ownClient(creator.sub, String(raw.customer ?? ""));
  const currency = client.currency as InvoiceCurrency;
  const amount = amountMinor(raw.amountMinor);
  const title = clean(raw.title, 120) || "Professional services";
  const linkId = await cryptoLink(cfg, creator, raw.payTo, currency, amount, `Invoice: ${title}`);
  await stripe.post("/v1/invoiceitems", { customer: client.customer_id, currency, amount, description: title });
  const inv = await stripe.post<Invoice>("/v1/invoices", {
    customer: client.customer_id,
    currency,
    collection_method: "send_invoice",
    days_until_due: 14,
    pending_invoice_items_behavior: "include",
    description: `${title}. Export of services.`,
    custom_fields: linkId ? [{ name: "Pay in crypto", value: `${siteUrl}/l/${linkId}`.slice(0, 140) }] : undefined,
    metadata: { pulse_owner: creator.sub, pulse_link: linkId ?? "" },
  });
  const fin = await stripe.post<Invoice>(`/v1/invoices/${inv.id}/finalize`, {});
  await saveDoc({ id: fin.id, kind: "invoice", owner_sub: creator.sub, customer_id: client.customer_id, link_id: linkId, amount_minor: amount, currency, title, status: fin.status, paid_via: null });
  return { invoice: invoiceView(fin), linkId };
}

/** A quote for a bigger job: finalized with a PDF; when the client accepts, it becomes an invoice payable by card or crypto. */
export async function createClientQuote(creator: Creator, raw: Record<string, unknown>) {
  const client = await ownClient(creator.sub, String(raw.customer ?? ""));
  const amount = amountMinor(raw.amountMinor);
  const title = clean(raw.title, 120) || "Project";
  const q = await stripe.post<{ id: string; status: string }>("/v1/quotes", {
    customer: client.customer_id,
    collection_method: "send_invoice",
    invoice_settings: { days_until_due: 14 },
    line_items: [{ price_data: { currency: client.currency, product: PRODUCTS.retainer, unit_amount: amount }, quantity: 1 }],
    header: `Quote: ${title}`,
    description: "Payable by card or in crypto (USDT or BNB on BNB Smart Chain) through Anchorium Pulse once accepted.",
    footer: FOOTER,
    metadata: { pulse_owner: creator.sub, pulse_title: title },
  });
  const fin = await stripe.post<{ id: string; status: string; number: string | null }>(`/v1/quotes/${q.id}/finalize`, {});
  await saveDoc({ id: fin.id, kind: "quote", owner_sub: creator.sub, customer_id: client.customer_id, link_id: null, amount_minor: amount, currency: client.currency, title, status: fin.status, paid_via: null });
  return { quote: fin };
}

/** The client accepted: Stripe turns the quote into a draft invoice; we add the crypto link and send it. */
export async function acceptClientQuote(cfg: AppConfig, creator: Creator, siteUrl: string, quoteId: string, payTo: unknown) {
  const doc = await db().prepare("SELECT * FROM seller_docs WHERE id = ?1 AND owner_sub = ?2 AND kind = 'quote'").bind(quoteId, creator.sub).first<DocRow>();
  if (!doc) throw new Error("That quote isn't yours.");
  const q = await stripe.post<{ id: string; status: string; invoice: string | null }>(`/v1/quotes/${quoteId}/accept`, {});
  if (!q.invoice) throw new Error("Stripe didn't create an invoice for this quote.");
  const currency = doc.currency as InvoiceCurrency;
  const linkId = await cryptoLink(cfg, creator, payTo, currency, doc.amount_minor, `Quote: ${doc.title}`);
  if (linkId) await stripe.post(`/v1/invoices/${q.invoice}`, { custom_fields: [{ name: "Pay in crypto", value: `${siteUrl}/l/${linkId}`.slice(0, 140) }], metadata: { pulse_owner: creator.sub, pulse_link: linkId } });
  const fin = await stripe.post<Invoice>(`/v1/invoices/${q.invoice}/finalize`, {});
  await db().prepare("UPDATE seller_docs SET status = 'accepted', updated_at = ?2 WHERE id = ?1").bind(quoteId, now()).run();
  await saveDoc({ id: fin.id, kind: "invoice", owner_sub: creator.sub, customer_id: doc.customer_id, link_id: linkId, amount_minor: doc.amount_minor, currency, title: doc.title, status: fin.status, paid_via: null });
  return { invoice: invoiceView(fin), linkId };
}

/**
 * A monthly retainer as a Subscription Schedule: an optional pilot phase at a lower fee, then the full fee, then it
 * ends. Each month Stripe sends an invoice; the client pays it by card or with a crypto link from Pulse.
 */
export async function createRetainer(creator: Creator, raw: Record<string, unknown>) {
  const client = await ownClient(creator.sub, String(raw.customer ?? ""));
  const full = amountMinor(raw.monthlyMinor);
  const months = Math.round(Number(raw.months ?? 12));
  const pilotMonths = Math.round(Number(raw.pilotMonths ?? 0));
  const pilot = pilotMonths > 0 ? amountMinor(raw.pilotMinor) : 0;
  if (!(months >= 2 && months <= 36)) throw new Error("A retainer runs 2 to 36 months.");
  if (!(pilotMonths >= 0 && pilotMonths < months)) throw new Error("The pilot must be shorter than the retainer.");
  const title = clean(raw.title, 120) || "Monthly retainer";
  const item = (amount: number) => [{ price_data: { currency: client.currency, product: PRODUCTS.retainer, unit_amount: amount, recurring: { interval: "month" } }, quantity: 1 }];
  const phases: Record<string, unknown>[] = [];
  if (pilotMonths) phases.push({ items: item(pilot), iterations: pilotMonths, metadata: { pulse_phase: "pilot" } });
  phases.push({ items: item(full), iterations: months - pilotMonths, metadata: { pulse_phase: "full" } });
  const s = await stripe.post<{ id: string; status: string; subscription: string | null }>("/v1/subscription_schedules", {
    customer: client.customer_id,
    start_date: "now",
    end_behavior: "cancel",
    default_settings: { collection_method: "send_invoice", invoice_settings: { days_until_due: 7 }, description: title },
    phases,
    metadata: { pulse_owner: creator.sub, pulse_title: title },
  });
  await saveDoc({ id: s.id, kind: "retainer", owner_sub: creator.sub, customer_id: client.customer_id, link_id: null, amount_minor: full, currency: client.currency, title, status: s.status, paid_via: null });
  return { schedule: s };
}

/** Invoices of one client (retainer months included), each with the crypto link if one exists. */
export async function clientInvoices(ownerSub: string, customerId: string) {
  await ownClient(ownerSub, customerId);
  const [list, docs] = await Promise.all([
    stripe.get<List<Invoice>>("/v1/invoices", { customer: customerId, limit: 24 }),
    db().prepare("SELECT id, link_id FROM seller_docs WHERE customer_id = ?1 AND kind = 'invoice'").bind(customerId).all<{ id: string; link_id: string | null }>(),
  ]);
  const links = new Map(docs.results.map((d) => [d.id, d.link_id]));
  for (const inv of list.data) {
    const d = links.get(inv.id);
    if (d !== undefined) await db().prepare("UPDATE seller_docs SET status = ?2, paid_via = COALESCE(paid_via, ?3), updated_at = ?4 WHERE id = ?1").bind(inv.id, inv.status, inv.status === "paid" ? (inv.paid_out_of_band ? "crypto" : "card") : null, now()).run();
  }
  return { invoices: list.data.filter((i) => i.status !== "draft").map((i) => ({ ...invoiceView(i), linkId: links.get(i.id) ?? null })) };
}

/** A crypto link for an existing open invoice (a retainer month, say): the seller shares it with the client. */
export async function linkForInvoice(cfg: AppConfig, creator: Creator, invoiceId: string, payTo: unknown) {
  const inv = await stripe.get<Invoice>(`/v1/invoices/${invoiceId}`);
  await ownClient(creator.sub, inv.customer);
  if (inv.status !== "open") throw new Error("Only open invoices can get a crypto link.");
  const existing = await db().prepare("SELECT link_id FROM seller_docs WHERE id = ?1").bind(invoiceId).first<{ link_id: string | null }>();
  if (existing?.link_id) return { linkId: existing.link_id };
  if (!isInvoiceCurrency(inv.currency)) throw new Error("Crypto links work for USD, EUR and INR invoices.");
  const linkId = await cryptoLink(cfg, creator, payTo, inv.currency, inv.amount_remaining, `Invoice ${inv.number ?? inv.id}`);
  if (!linkId) throw new Error("Sign in with your wallet (or enter the address to be paid) to make a crypto link.");
  await saveDoc({ id: inv.id, kind: "invoice", owner_sub: creator.sub, customer_id: inv.customer, link_id: linkId, amount_minor: inv.amount_remaining, currency: inv.currency, title: `Invoice ${inv.number ?? ""}`.trim(), status: inv.status, paid_via: null });
  return { linkId };
}

/**
 * A Pulse payment link was paid on-chain. If it belongs to a Stripe invoice, mark that invoice paid out of band and
 * note the settlement (chain + transaction) on it, so Stripe stays the single ledger for card and crypto alike.
 */
export async function settleInvoiceFromLink(linkId: string, txHash: string): Promise<void> {
  try {
    const doc = await db().prepare("SELECT * FROM seller_docs WHERE link_id = ?1 AND kind = 'invoice'").bind(linkId).first<DocRow>();
    if (!doc) return;
    const inv = await stripe.get<Invoice>(`/v1/invoices/${doc.id}`);
    if (inv.status === "open") {
      await stripe.post(`/v1/invoices/${doc.id}`, { metadata: { pulse_settlement: `BNB Smart Chain ${txHash}` } });
      await stripe.post(`/v1/invoices/${doc.id}/pay`, { paid_out_of_band: true });
    }
    await db().prepare("UPDATE seller_docs SET status = 'paid', paid_via = 'crypto', updated_at = ?2 WHERE id = ?1").bind(doc.id, now()).run();
    await db().prepare("UPDATE pay_links SET status = 'closed' WHERE id = ?1").bind(linkId).run();
  } catch (e) {
    console.error("[billing/settle]", (e as Error).message);
  }
}

/** The link page shows "Pay this invoice by card" (Stripe's hosted invoice page) when a link belongs to an invoice. */
export async function invoiceForLink(linkId: string): Promise<{ id: string; number: string | null; hostedUrl: string | null; status: string } | null> {
  const doc = await db().prepare("SELECT id FROM seller_docs WHERE link_id = ?1 AND kind = 'invoice'").bind(linkId).first<{ id: string }>();
  if (!doc) return null;
  const inv = await stripe.get<Invoice>(`/v1/invoices/${doc.id}`).catch(() => null);
  return inv ? { id: inv.id, number: inv.number, hostedUrl: inv.hosted_invoice_url, status: inv.status } : null;
}

export type { Plan };

/** invoice.paid (webhook): a client paid a seller's invoice by card on Stripe. Meter it as a settled payment, once. */
export async function meterInvoicePaid(inv: { id: string; customer: string; paid_out_of_band?: boolean }): Promise<void> {
  try {
    if (inv.paid_out_of_band) return; // crypto settlements are metered when the on-chain payment is recorded
    const client = await db().prepare("SELECT owner_sub FROM seller_clients WHERE customer_id = ?1").bind(inv.customer).first<{ owner_sub: string }>();
    if (!client) return;
    await db().prepare("UPDATE seller_docs SET status = 'paid', paid_via = COALESCE(paid_via, 'card'), updated_at = ?2 WHERE id = ?1").bind(inv.id, now()).run();
    const row = await sellerRow(client.owner_sub);
    if (!row?.subscription_id) return;
    await reportPayments(row.customer_id, 1, `inv-${inv.id}`);
  } catch (e) {
    if (!(e instanceof StripeError && /identifier/i.test(e.message))) console.error("[billing/invoice-paid]", (e as Error).message);
  }
}
