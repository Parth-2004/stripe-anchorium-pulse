import { BILLING_CURRENCIES, LOOKUP, METER_EVENT, PAYMENT_FEE, PLAN_FEE, PRODUCTS, type BillingCurrency, type Plan } from "./billing-model";
import { isMissing, stripe, type List } from "./stripe-client.server";

/**
 * The Stripe catalog for Pulse Pro, created idempotently (fixed product ids, prices by lookup key, the meter by event
 * name): run it again and it finds everything instead of duplicating. Each price carries `currency_options`, so one
 * price bills in USD, EUR, GBP, INR, SGD, AED and JPY at local amounts.
 */

export type StripePrice = {
  id: string;
  lookup_key: string | null;
  currency: string;
  unit_amount: number | null;
  product: string;
  recurring: { usage_type: string; meter?: string | null; interval: string } | null;
  currency_options?: Record<string, { unit_amount: number | null }>;
};
export type Meter = { id: string; event_name: string; status: string };
export type Catalog = { meter: Meter; prices: Partial<Record<keyof typeof LOOKUP, StripePrice>> };

export async function findMeter(): Promise<Meter | null> {
  const list = await stripe.get<List<Meter>>("/v1/billing/meters", { limit: 100 });
  return list.data.find((m) => m.event_name === METER_EVENT && m.status === "active") ?? null;
}

async function findPrices(): Promise<Catalog["prices"]> {
  const list = await stripe.get<List<StripePrice>>("/v1/prices", { lookup_keys: Object.values(LOOKUP), active: true, limit: 10 });
  const out: Catalog["prices"] = {};
  for (const [k, key] of Object.entries(LOOKUP) as [keyof typeof LOOKUP, string][]) {
    const p = list.data.find((x) => x.lookup_key === key);
    if (p) out[k] = p;
  }
  return out;
}

export async function getCatalog(): Promise<Catalog | null> {
  const [meter, prices] = await Promise.all([findMeter(), findPrices()]);
  if (!meter || !prices.proFee || !prices.proPayments || !prices.scaleFee || !prices.scalePayments) return null;
  return { meter, prices };
}

/** The catalog, creating whatever is missing first. Safe to call on every setup step. */
export async function ensureCatalog(): Promise<{ catalog: Catalog; created: { label: string; id: string }[] }> {
  const existing = await getCatalog();
  if (existing) return { catalog: existing, created: [] };
  const created: { label: string; id: string }[] = [];

  let meter = await findMeter();
  if (!meter) {
    meter = await stripe.post<Meter>("/v1/billing/meters", {
      display_name: "Payments settled by Pulse",
      event_name: METER_EVENT,
      default_aggregation: { formula: "sum" },
      customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
      value_settings: { event_payload_key: "value" },
    });
    created.push({ label: "Billing meter: payments settled by Pulse", id: meter.id });
  }

  const products: [string, string, string, string?][] = [
    [PRODUCTS.platform, "Pulse Pro platform", "Payment links, invoices, quotes and retainers payable by card or crypto, with the agent console."],
    [PRODUCTS.payments, "Settled payments", "Each payment Pulse settles for you: card (Stripe) or on-chain (BNB Smart Chain).", "payment"],
    [PRODUCTS.retainer, "Client retainer", "A monthly retainer a Pulse seller bills their client."],
  ];
  for (const [id, name, description, unit] of products) {
    try {
      await stripe.get(`/v1/products/${id}`);
    } catch (e) {
      if (!isMissing(e)) throw e;
      await stripe.post("/v1/products", { id, name, description, unit_label: unit, metadata: { pulse: "1" } });
      created.push({ label: `Product: ${name}`, id });
    }
  }

  const prices = await findPrices();
  const options = (amounts: Record<BillingCurrency, number>) =>
    Object.fromEntries(BILLING_CURRENCIES.filter((c) => c !== "usd").map((c) => [c, { unit_amount: amounts[c] }]));
  const make = async (key: keyof typeof LOOKUP, plan: Plan, metered: boolean) => {
    if (prices[key]) return;
    const amounts = metered ? PAYMENT_FEE[plan] : PLAN_FEE[plan];
    const p = await stripe.post<StripePrice>("/v1/prices", {
      product: metered ? PRODUCTS.payments : PRODUCTS.platform,
      currency: "usd",
      unit_amount: amounts.usd,
      recurring: metered ? { interval: "month", usage_type: "metered", meter: meter!.id } : { interval: "month", usage_type: "licensed" },
      currency_options: options(amounts),
      lookup_key: LOOKUP[key],
      transfer_lookup_key: true,
      nickname: `${plan === "pro" ? "Pro" : "Scale"} ${metered ? "per settled payment" : "monthly"}`,
      metadata: { pulse: "1", plan },
    });
    prices[key] = p;
    created.push({ label: `Price ${LOOKUP[key]} in ${BILLING_CURRENCIES.length} currencies`, id: p.id });
  };
  await make("proFee", "pro", false);
  await make("proPayments", "pro", true);
  await make("scaleFee", "scale", false);
  await make("scalePayments", "scale", true);
  return { catalog: { meter, prices }, created };
}

export function planPrices(cat: Catalog, plan: Plan): { fee: StripePrice; payments: StripePrice } {
  const fee = plan === "scale" ? cat.prices.scaleFee : cat.prices.proFee;
  const payments = plan === "scale" ? cat.prices.scalePayments : cat.prices.proPayments;
  if (!fee || !payments) throw new Error("The Pulse Pro catalog isn't set up yet.");
  return { fee, payments };
}

/** Which plan a subscription is on, from its items' lookup keys. */
export function planOf(items: { price: { lookup_key: string | null } }[]): Plan | null {
  const keys = items.map((i) => i.price.lookup_key);
  if (keys.includes(LOOKUP.scaleFee)) return "scale";
  if (keys.includes(LOOKUP.proFee)) return "pro";
  return null;
}

/** Reports settled payments for a Stripe customer to the meter. `identifier` makes a report idempotent. */
export async function reportPayments(customerId: string, count: number, identifier: string, timestamp?: number): Promise<void> {
  await stripe.post("/v1/billing/meter_events", {
    event_name: METER_EVENT,
    payload: { stripe_customer_id: customerId, value: String(count) },
    identifier,
    timestamp,
  });
}

/**
 * How much of a customer's usage Stripe has aggregated on the meter in [start, end) (unix seconds, minute-aligned).
 * Meter events are processed asynchronously, so a just-sent event can take a few seconds (sometimes longer) to count.
 */
export async function meteredTotal(meterId: string, customerId: string, start: number, end: number): Promise<number> {
  const list = await stripe.get<List<{ aggregated_value: number }>>(`/v1/billing/meters/${meterId}/event_summaries`, {
    customer: customerId,
    start_time: start - (start % 60),
    end_time: end - (end % 60),
    limit: 10,
  });
  return list.data.reduce((sum, s) => sum + Number(s.aggregated_value || 0), 0);
}
