import { ensureCatalog, findMeter, meteredTotal, planOf, planPrices, reportPayments } from "./billing-catalog.server";
import {
  LAB,
  LAUNCH_CREDITS,
  PRODUCTS,
  addMonths,
  compare,
  expectedProInvoices,
  expectedRetainer,
  monthIndex,
  retainerRail,
  type AuditLine,
} from "./billing-model";
import { creditBalance, invoiceView, meteredCount, type Invoice } from "./billing-seller.server";
import { StripeError, stripe, type List } from "./stripe-client.server";

/**
 * The Billing Lab: one Pulse seller's year, fast-forwarded with a Stripe test clock and checked invoice by invoice.
 *
 * On one clock: Lena (Berlin, pays Pulse Pro in EUR, with launch credits and a usage alert) and her client Northwind
 * (Austin, pays Lena a USD retainer run by a Subscription Schedule: pilot, then full fee, then it ends). Each step
 * reports the month's settled payments to the meter, settles the client's open retainer invoices (card in odd months,
 * USDT through Pulse in even months, recorded as paid out of band) and advances the clock one month. The audit
 * compares every invoice Stripe produced with what the plan and the contract say it should be.
 */

const LAB_PREFIX = "Pulse lab · ";
const MAX_LABS = 8;

type TestClock = { id: string; name: string | null; status: string; frozen_time: number; created: number };
type Customer = { id: string; name: string | null; metadata: Record<string, string>; invoice_settings: { default_payment_method: string | null } };
type Subscription = { id: string; status: string; currency: string; items: { data: { id: string; price: { id: string; lookup_key: string | null; recurring: { usage_type: string } | null } }[] } };

async function labClock(id: string): Promise<TestClock> {
  if (!/^clock_[A-Za-z0-9]+$/.test(id)) throw new Error("Unknown lab");
  const c = await stripe.get<TestClock>(`/v1/test_helpers/test_clocks/${id}`);
  if (!(c.name ?? "").startsWith(LAB_PREFIX)) throw new Error("That clock isn't a Pulse lab.");
  return c;
}

async function labCustomers(clockId: string): Promise<{ seller: Customer; client: Customer }> {
  const list = await stripe.get<List<Customer>>("/v1/customers", { test_clock: clockId, limit: 3 });
  const seller = list.data.find((c) => c.metadata.pulse_lab_role === "seller");
  const client = list.data.find((c) => c.metadata.pulse_lab_role === "client");
  if (!seller || !client) throw new Error("This lab is incomplete. Start a new one.");
  return { seller, client };
}

async function attachCard(customer: string, card: string): Promise<string> {
  const pm = await stripe
    .post<{ id: string }>(`/v1/payment_methods/${card}/attach`, { customer })
    .catch(() => stripe.post<{ id: string }>("/v1/payment_methods/pm_card_visa/attach", { customer }));
  await stripe.post(`/v1/customers/${customer}`, { invoice_settings: { default_payment_method: pm.id } });
  return pm.id;
}

type PaidInvoice = { id: string; status: string; payment_intent?: { status: string; last_payment_error?: { message?: string } | null } | string | null };

/** Charges a card invoice off-session (merchant-initiated), as Stripe does on renewals. Throws with Stripe's reason. */
async function payOffSession(invoice: string, pm: string): Promise<void> {
  const inv = await stripe.post<PaidInvoice>(`/v1/invoices/${invoice}/pay`, { payment_method: pm, off_session: true });
  if (inv.status !== "paid") throw new Error(`Stripe left invoice ${invoice} ${inv.status} after an off-session charge.`);
}

/** Starts a lab: about 14 Stripe calls. Old labs beyond the newest 8 are deleted (with everything on their clocks). */
export async function startLab() {
  const { catalog, created } = await ensureCatalog();
  const clocks = await stripe.get<List<TestClock>>("/v1/test_helpers/test_clocks", { limit: 100 });
  const labs = clocks.data.filter((c) => (c.name ?? "").startsWith(LAB_PREFIX)).sort((a, b) => b.created - a.created);
  await Promise.all(labs.slice(MAX_LABS - 1).map((c) => stripe.del(`/v1/test_helpers/test_clocks/${c.id}`).catch(() => null)));

  const nowS = Math.floor(Date.now() / 1000);
  const epoch = nowS - (nowS % 3600);
  const clock = await stripe.post<TestClock>("/v1/test_helpers/test_clocks", { frozen_time: epoch, name: `${LAB_PREFIX}${new Date(epoch * 1000).toISOString().slice(0, 16).replace("T", " ")}` });
  const meta = { pulse_lab: clock.id, pulse_epoch: String(epoch) };

  const s = LAB.seller;
  const seller = await stripe.post<Customer>("/v1/customers", {
    name: s.name,
    email: s.email,
    address: { line1: s.line1, city: s.city, postal_code: s.postal, country: s.country },
    preferred_locales: [s.locale],
    test_clock: clock.id,
    invoice_settings: { footer: "Export of services under LUT without payment of IGST. Anchorium Pulse, Bengaluru, India." },
    metadata: { ...meta, pulse_lab_role: "seller" },
  });
  const sellerPm = await attachCard(seller.id, "pm_card_de");
  const { fee, payments } = planPrices(catalog, s.plan);
  const sub = await stripe.post<Subscription>("/v1/subscriptions", {
    customer: seller.id,
    currency: s.currency,
    items: [{ price: fee.id, quantity: 1 }, { price: payments.id }],
    default_payment_method: sellerPm,
    description: "Anchorium Pulse Pro (Billing Lab)",
    metadata: { ...meta, pulse_plan: s.plan },
    // Stripe India asks for 3D Secure on a customer-present charge from a card issued abroad, and nobody is at the
    // keyboard in the lab. So the first invoice is left open here and paid off-session right below, the way every
    // renewal is charged (the card stands in for one Lena saved through Pulse Pro Checkout, where 3DS runs for real).
    payment_behavior: "default_incomplete",
  });
  const first = await stripe.get<{ latest_invoice: string | null }>(`/v1/subscriptions/${sub.id}`);
  if (first.latest_invoice) await payOffSession(first.latest_invoice, sellerPm);
  const grant = await stripe.post<{ id: string }>("/v1/billing/credit_grants", {
    customer: seller.id,
    name: "Pulse launch credits (20 payments)",
    category: "promotional",
    amount: { type: "monetary", monetary: { currency: s.currency, value: LAUNCH_CREDITS[s.currency] } },
    applicability_config: { scope: { price_type: "metered" } },
    metadata: meta,
  });
  let alert: string | null = null;
  try {
    alert = (
      await stripe.post<{ id: string }>("/v1/billing/alerts", {
        alert_type: "usage_threshold",
        title: `Pulse lab: Lena passed 40 settled payments`,
        usage_threshold: { gte: 40, meter: catalog.meter.id, recurrence: "one_time", filters: [{ type: "customer", customer: seller.id }] },
      })
    ).id;
  } catch (e) {
    console.error("[lab] alert", (e as Error).message);
  }

  const c = LAB.client;
  const client = await stripe.post<Customer>("/v1/customers", {
    name: c.name,
    email: c.email,
    address: { line1: c.line1, city: c.city, postal_code: c.postal, country: c.country },
    preferred_locales: [c.locale],
    test_clock: clock.id,
    invoice_settings: { footer: "Pay by card on this page, or in crypto (USDT or BNB on BNB Smart Chain) with the Pulse link. Billed through Anchorium Pulse." },
    metadata: { ...meta, pulse_lab_role: "client" },
  });
  const clientPm = await attachCard(client.id, "pm_card_us");
  const r = LAB.retainer;
  const item = (amount: number) => [{ price_data: { currency: c.currency, product: PRODUCTS.retainer, unit_amount: amount, recurring: { interval: "month" } }, quantity: 1 }];
  const schedule = await stripe.post<{ id: string; subscription: string | null }>("/v1/subscription_schedules", {
    customer: client.id,
    start_date: "now",
    end_behavior: "cancel",
    default_settings: { collection_method: "send_invoice", invoice_settings: { days_until_due: 7 }, description: "Design retainer: lena.ai for Northwind Studio" },
    phases: [
      { items: item(r.pilotAmount), iterations: r.pilotMonths, metadata: { pulse_phase: "pilot" } },
      { items: item(r.fullAmount), iterations: r.totalMonths - r.pilotMonths, metadata: { pulse_phase: "full" } },
    ],
    metadata: { ...meta, pulse_card: clientPm },
  });

  return {
    lab: clock.id,
    objects: [
      ...created,
      { label: `Test clock frozen at ${new Date(epoch * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`, id: clock.id },
      { label: "Seller: Lena (Berlin), pays Pulse in EUR", id: seller.id },
      { label: "Pulse Pro subscription: EUR platform fee + metered settled payments", id: sub.id },
      { label: "Launch credits: 20 free payments (metered usage only)", id: grant.id },
      ...(alert ? [{ label: "Usage alert at 40 payments", id: alert }] : []),
      { label: "Client: Northwind Studio (Austin), billed in USD", id: client.id },
      { label: "Retainer schedule: 3 pilot months at $800, then 9 at $1,200, then ends", id: schedule.id },
    ],
  };
}

function sortByCreated(list: Invoice[]): Invoice[] {
  return [...list].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
}

/** The lab's state: clock, both customers' invoices, Lena's next invoice preview, a Scale what-if, and the audit. */
export async function labState(clockId: string) {
  const clock = await labClock(clockId);
  const { seller, client } = await labCustomers(clockId);
  const epoch = Number(seller.metadata.pulse_epoch) || clock.created;
  const subs = await stripe.get<List<Subscription>>("/v1/subscriptions", { customer: seller.id, limit: 1, status: "all" });
  const sub = subs.data[0];
  const [sellerInv, clientInv, credits] = await Promise.all([
    stripe.get<List<Invoice>>("/v1/invoices", { customer: seller.id, limit: 30 }),
    stripe.get<List<Invoice>>("/v1/invoices", { customer: client.id, limit: 30 }),
    creditBalance(seller.id),
  ]);
  let next: Invoice | null = null;
  let scale: Invoice | null = null;
  if (sub && sub.status !== "canceled" && clock.status === "ready") {
    const { catalog } = await ensureCatalog();
    const target = planPrices(catalog, "scale");
    const swap = sub.items.data.map((i) => ({ id: i.id, price: i.price.recurring?.usage_type === "metered" ? target.payments.id : target.fee.id }));
    [next, scale] = await Promise.all([
      stripe.post<Invoice>("/v1/invoices/create_preview", { customer: seller.id, subscription: sub.id }).catch(() => null),
      planOf(sub.items.data) === "pro"
        ? stripe.post<Invoice>("/v1/invoices/create_preview", { customer: seller.id, subscription: sub.id, subscription_details: { items: swap, proration_behavior: "none" } }).catch(() => null)
        : Promise.resolve(null),
    ]);
  }

  const pro = sortByCreated(sellerInv.data.filter((i) => i.status !== "draft" && i.status !== "void"));
  const ret = sortByCreated(clientInv.data.filter((i) => i.status !== "draft" && i.status !== "void"));
  const expPro = expectedProInvoices();
  const proAudit: AuditLine[] = expPro.map((e) => {
    const inv = pro[e.index];
    const note = e.index === 0 ? "First platform fee (in advance)" : `${e.payments} payments${e.credit ? `, ${e.credit === e.metered ? "all" : "part"} covered by launch credits` : ""}`;
    return { ...compare(`Pro invoice ${e.index + 1}`, e.total, inv, LAB.seller.currency, note), payments: inv ? meteredCount(inv) : null } as AuditLine & { payments: number | null };
  });
  const retAudit: AuditLine[] = Array.from({ length: LAB.retainer.totalMonths }, (_, m) => {
    const inv = ret[m];
    const rail = inv?.status === "paid" ? (inv.paid_out_of_band ? "USDT via Pulse" : "card") : retainerRail(m) === "card" ? "card (planned)" : "USDT (planned)";
    return compare(`Retainer month ${m + 1}`, expectedRetainer(m), inv, LAB.client.currency, `${m < LAB.retainer.pilotMonths ? "Pilot" : "Full fee"} · ${rail}`);
  });
  const month = monthIndex(epoch, clock.frozen_time);
  return {
    lab: clock.id,
    clock: { status: clock.status, frozenTime: clock.frozen_time, epoch, month, done: month >= LAB.months },
    seller: { id: seller.id, name: seller.name, subscription: sub?.id ?? null, plan: sub ? planOf(sub.items.data) : null, credits },
    client: { id: client.id, name: client.name },
    next: next ? invoiceView(next) : null,
    scaleWhatIf: scale ? invoiceView(scale) : null,
    proInvoices: pro.map(invoiceView),
    retainerInvoices: ret.map(invoiceView),
    audit: {
      pro: proAudit,
      retainer: retAudit,
      checked: [...proAudit, ...retAudit].filter((a) => a.actual !== null).length,
      mismatches: [...proAudit, ...retAudit].filter((a) => a.actual !== null && !a.ok).length,
    },
  };
}

/** Settles the client's open retainer invoices: card in odd months, USDT through Pulse (paid out of band) in even months. */
async function settleRetainer(client: Customer, epoch: number, cardPm: string | null) {
  const open = await stripe.get<List<Invoice>>("/v1/invoices", { customer: client.id, status: "open", limit: 12 });
  const done: { id: string; rail: "card" | "crypto" }[] = [];
  for (const inv of open.data) {
    const m = monthIndex(epoch, inv.created);
    const rail = retainerRail(m);
    if (rail === "card" && cardPm) {
      await stripe.post(`/v1/invoices/${inv.id}/pay`, { payment_method: cardPm });
    } else {
      await stripe.post(`/v1/invoices/${inv.id}`, { metadata: { pulse_settlement: "USDT on BNB Smart Chain via a Pulse payment link (simulated in the lab)" } });
      await stripe.post(`/v1/invoices/${inv.id}/pay`, { paid_out_of_band: true });
    }
    done.push({ id: inv.id, rail });
  }
  return done;
}

/** One lab month: meter the month's payments, settle the retainer, advance the clock past the next renewal (+2 h). */
export async function labStep(clockId: string) {
  const clock = await labClock(clockId);
  if (clock.status !== "ready") throw new Error("The clock is still moving. Wait a moment.");
  const { seller, client } = await labCustomers(clockId);
  const epoch = Number(seller.metadata.pulse_epoch) || clock.created;
  const month = monthIndex(epoch, clock.frozen_time);
  const sched = await stripe.get<List<{ id: string; metadata: Record<string, string> }>>("/v1/subscription_schedules", { customer: client.id, limit: 1 });
  const cardPm = sched.data[0]?.metadata.pulse_card ?? client.invoice_settings.default_payment_method;
  const settled = await settleRetainer(client, epoch, cardPm);
  // A renewal Stripe couldn't charge on its own (for example a bank asking for 3DS) is retried off-session here.
  const sellerPm = seller.invoice_settings.default_payment_method;
  if (sellerPm) {
    const openPro = await stripe.get<List<Invoice>>("/v1/invoices", { customer: seller.id, status: "open", limit: 12 });
    for (const inv of openPro.data) await payOffSession(inv.id, sellerPm).catch((e) => console.error("[lab] pro invoice", inv.id, (e as Error).message));
  }
  if (month >= LAB.months) return { month, reported: 0, settled, advancedTo: null, done: true, pending: false };

  const count = LAB.payments[month]!;
  try {
    await reportPayments(seller.id, count, `${clockId}-m${month}`, Math.max(clock.frozen_time, epoch + 60));
  } catch (e) {
    if (!(e instanceof StripeError && /identifier/i.test(e.message))) throw e;
  }
  // Meter events are aggregated asynchronously. If the clock closed the period before Stripe counted them, that month's
  // invoice would bill 0 payments, so the clock only moves once the meter shows this month's total. Otherwise the step
  // reports `pending` and the caller simply calls it again (the meter event is idempotent by its identifier).
  const from = addMonths(epoch, month);
  const until = addMonths(epoch, month + 1);
  const meter = await findMeter();
  let counted = false;
  for (let i = 0; i < 6 && !counted; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      counted = !meter || (await meteredTotal(meter.id, seller.id, from, until)) >= count;
    } catch (e) {
      // Summaries unavailable: fall back to the plain wait rather than block the lab.
      console.error("[lab] meter summary", (e as Error).message);
      counted = true;
    }
  }
  if (!counted) return { month, reported: count, settled, advancedTo: null, done: false, pending: true };
  const to = addMonths(epoch, month + 1) + 2 * 3600;
  await stripe.post(`/v1/test_helpers/test_clocks/${clockId}/advance`, { frozen_time: to });
  return { month, reported: count, settled, advancedTo: to, done: false, pending: false };
}

export async function deleteLab(clockId: string): Promise<void> {
  await labClock(clockId);
  await stripe.del(`/v1/test_helpers/test_clocks/${clockId}`);
}
