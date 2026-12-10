/**
 * Pulse on Stripe Billing: plans, local-currency prices, and the math the app checks Stripe against.
 *
 * Pulse charges no protocol fee on-chain. It earns from sellers through **Pulse Pro**, a Stripe Billing subscription:
 * a monthly platform fee in the seller's own currency plus a metered fee per payment Pulse settles for them (card or
 * on-chain), with promotional credits for new sellers. Sellers in turn bill their own clients abroad with Stripe
 * Invoices, Quotes and retainers (Subscription Schedules) that the client can pay by card or in crypto.
 *
 * Pure TypeScript, no imports: the browser, the Worker and `node --test` all use it.
 */

export const BILLING_CURRENCIES = ["usd", "eur", "gbp", "inr", "sgd", "aed", "jpy"] as const;
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

/** Currencies a seller can invoice a client in: the ones a Pulse payment link (and the contract's fiat label) supports. */
export const INVOICE_CURRENCIES = ["usd", "eur", "inr"] as const;
export type InvoiceCurrency = (typeof INVOICE_CURRENCIES)[number];

const ZERO_DECIMAL = new Set(["jpy", "krw", "vnd", "clp"]);
export const minorPerMajor = (c: string): number => (ZERO_DECIMAL.has(c.toLowerCase()) ? 1 : 100);

export function formatMoney(minor: number, currency: string): string {
  const major = minor / minorPerMajor(currency);
  const zero = minorPerMajor(currency) === 1;
  try {
    return new Intl.NumberFormat("en", {
      style: "currency",
      currency: currency.toUpperCase(),
      minimumFractionDigits: zero ? 0 : Number.isInteger(major) && Math.abs(major) >= 100 ? 0 : 2,
      maximumFractionDigits: zero ? 0 : 2,
    }).format(major);
  } catch {
    return `${major.toFixed(zero ? 0 : 2)} ${currency.toUpperCase()}`;
  }
}

// ---------- catalog ----------

/** The Billing Meter: one event per payment Pulse settles for a seller (value = number of payments). */
export const METER_EVENT = "pulse_settled_payment";

export const PRODUCTS = {
  platform: "pulse_pro_platform",
  payments: "pulse_settled_payments",
  retainer: "pulse_client_retainer",
} as const;

export type Plan = "pro" | "scale";

/** Monthly platform fee per plan, in minor units. Local prices, not live conversions. */
export const PLAN_FEE: Record<Plan, Record<BillingCurrency, number>> = {
  pro: { usd: 900, eur: 900, gbp: 800, inr: 49900, sgd: 1200, aed: 3500, jpy: 1400 },
  scale: { usd: 2900, eur: 2700, gbp: 2400, inr: 149900, sgd: 3900, aed: 10900, jpy: 4500 },
};

/** Fee per settled payment (the metered part), in minor units. Scale trades a higher fee for cheaper payments. */
export const PAYMENT_FEE: Record<Plan, Record<BillingCurrency, number>> = {
  pro: { usd: 25, eur: 23, gbp: 20, inr: 1500, sgd: 33, aed: 90, jpy: 38 },
  scale: { usd: 10, eur: 9, gbp: 8, inr: 600, sgd: 13, aed: 36, jpy: 15 },
};

export const LOOKUP = {
  proFee: "pulse_pro_monthly",
  proPayments: "pulse_pro_per_payment",
  scaleFee: "pulse_scale_monthly",
  scalePayments: "pulse_scale_per_payment",
} as const;

/** Launch credits for new sellers: 20 free Pro payments, in their currency. Applies to metered usage only. */
export const LAUNCH_CREDITS: Record<BillingCurrency, number> = Object.fromEntries(
  BILLING_CURRENCIES.map((c) => [c, PAYMENT_FEE.pro[c] * 20]),
) as Record<BillingCurrency, number>;

export function isBillingCurrency(c: unknown): c is BillingCurrency {
  return typeof c === "string" && (BILLING_CURRENCIES as readonly string[]).includes(c);
}

export function isInvoiceCurrency(c: unknown): c is InvoiceCurrency {
  return typeof c === "string" && (INVOICE_CURRENCIES as readonly string[]).includes(c);
}

/** Pulse payment links label amounts as INR / USD / EUR (the contract's fiat label). */
export function linkFiat(c: InvoiceCurrency): "INR" | "USD" | "EUR" {
  return c.toUpperCase() as "INR" | "USD" | "EUR";
}

// ---------- time ----------

/** Adds calendar months in UTC the way Stripe bills monthly (clamped to the month's last day). */
export function addMonths(unixS: number, months: number): number {
  const d = new Date(unixS * 1000);
  const day = d.getUTCDate();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last));
  return Math.floor(t.getTime() / 1000);
}

/** Whole billing months between the epoch and now (0 during the first month). */
export function monthIndex(epochS: number, nowS: number): number {
  let m = 0;
  while (addMonths(epochS, m + 1) <= nowS) m++;
  return m;
}

// ---------- the Billing Lab: 12 months of one seller, fast-forwarded with a test clock ----------

/**
 * Lena runs lena.ai, a design studio in Berlin. She pays Pulse Pro in EUR. Her client Northwind Studio (Austin, US)
 * pays her a USD retainer: a 3-month pilot at $800, then $1,200 a month for 9 months. Some months Northwind pays by
 * card, some months in USDT through Pulse (the invoice is then marked paid out of band, with the settlement noted).
 */
export const LAB = {
  seller: { name: "Lena Fischer (lena.ai)", email: "lena@lena-studio.example", city: "Berlin", line1: "Torstraße 140", postal: "10119", country: "DE", currency: "eur" as BillingCurrency, locale: "de", plan: "pro" as Plan },
  client: { name: "Northwind Studio LLC", email: "ap@northwind-studio.example", city: "Austin", line1: "600 Congress Ave", postal: "78701", country: "US", currency: "usd" as InvoiceCurrency, locale: "en-US" },
  retainer: { pilotAmount: 80000, pilotMonths: 3, fullAmount: 120000, totalMonths: 12 },
  /** Payments Pulse settles for Lena each month (cards from her clients plus on-chain payments to lena.ai). */
  payments: [18, 26, 31, 40, 35, 44, 52, 48, 57, 61, 55, 66],
  months: 12,
} as const;

/** Month m of the retainer (0-based): card in odd months, USDT on BNB Smart Chain in even months. */
export function retainerRail(m: number): "card" | "crypto" {
  return m % 2 === 1 ? "card" : "crypto";
}

export type ExpectedInvoice = { index: number; total: number; platform: number; metered: number; credit: number; payments: number };

/**
 * Every Pulse Pro invoice Lena should get. Invoice 0 is the first platform fee (in advance). Invoice m ≥ 1 is the next
 * platform fee plus the previous month's payments (in arrears), minus whatever launch credit is left.
 */
export function expectedProInvoices(plan: Plan = LAB.seller.plan, currency: BillingCurrency = LAB.seller.currency, payments: readonly number[] = LAB.payments, credit = LAUNCH_CREDITS[currency]): ExpectedInvoice[] {
  const out: ExpectedInvoice[] = [];
  let left = credit;
  for (let i = 0; i <= payments.length; i++) {
    const n = i === 0 ? 0 : payments[i - 1]!;
    const metered = n * PAYMENT_FEE[plan][currency];
    const used = Math.min(left, metered);
    left -= used;
    out.push({ index: i, platform: PLAN_FEE[plan][currency], metered, credit: used, payments: n, total: PLAN_FEE[plan][currency] + metered - used });
  }
  return out;
}

export function expectedRetainer(m: number): number {
  return m < LAB.retainer.pilotMonths ? LAB.retainer.pilotAmount : LAB.retainer.fullAmount;
}

export type AuditLine = { label: string; expected: number; actual: number | null; currency: string; ok: boolean; status: string | null; invoice: string | null; note?: string };

export function compare(label: string, expected: number, inv: { id: string; total: number; status: string } | undefined, currency: string, note?: string): AuditLine {
  return { label, expected, actual: inv?.total ?? null, currency, ok: !!inv && inv.total === expected, status: inv?.status ?? null, invoice: inv?.id ?? null, note };
}

// ---------- links ----------

export function dashboardUrl(id: string | null | undefined): string | null {
  if (!id) return null;
  const base = "https://dashboard.stripe.com/test";
  const map: [string, string][] = [
    ["cus_", "customers"],
    ["sub_sched_", "subscription_schedules"],
    ["sub_", "subscriptions"],
    ["in_", "invoices"],
    ["qt_", "quotes"],
    ["price_", "prices"],
    ["prod_", "products"],
    ["clock_", "test-clocks"],
    ["mtr_", "billing/meters"],
    ["credgr_", "billing/credit-grants"],
    ["alrt_", "billing/alerts"],
    ["cs_", "checkout/sessions"],
    ["evt_", "events"],
    ["pi_", "payments"],
  ];
  if (id.startsWith("pulse_")) return `${base}/products/${id}`;
  for (const [p, path] of map) if (id.startsWith(p)) return `${base}/${path}/${id}`;
  return null;
}
