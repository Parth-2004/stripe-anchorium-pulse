#!/usr/bin/env node
/**
 * One-time Stripe setup for a deployment (test mode only):
 *   1. creates (or finds) the webhook endpoint <SITE>/api/stripe/webhook with the events Pulse uses,
 *   2. prints the signing secret ONCE when the endpoint is new (set it with `npx wrangler secret put STRIPE_WEBHOOK_SECRET`).
 * The Billing catalog (meter, products, prices in 7 currencies) is created by the app itself: POST /api/billing/catalog,
 * or automatically when the Billing Lab starts.
 *
 *   STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.mjs https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev
 */
const key = process.env.STRIPE_SECRET_KEY ?? "";
const site = (process.argv[2] ?? "").replace(/\/$/, "");
if (!/^sk_test_/.test(key)) {
  console.error("Set STRIPE_SECRET_KEY to a test-mode key (sk_test_…).");
  process.exit(2);
}
if (!/^https:\/\//.test(site)) {
  console.error("Usage: node scripts/stripe-setup.mjs https://your-deployment.example");
  process.exit(2);
}
const EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "invoice.paid",
];
const api = async (method, path, params) => {
  const body = params ? new URLSearchParams(params).toString() : undefined;
  const res = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-12-18.acacia", ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message ?? `Stripe ${res.status}`);
  return json;
};
const url = `${site}/api/stripe/webhook`;
const list = await api("GET", "/v1/webhook_endpoints?limit=100");
const found = list.data.find((e) => e.url === url);
if (found) {
  const missing = EVENTS.filter((e) => !found.enabled_events.includes(e) && !found.enabled_events.includes("*"));
  if (missing.length) {
    const p = new URLSearchParams();
    for (const e of new Set([...found.enabled_events, ...EVENTS])) p.append("enabled_events[]", e);
    await api("POST", `/v1/webhook_endpoints/${found.id}`, p);
    console.log(`Webhook ${found.id}: added ${missing.join(", ")}. Its signing secret is unchanged.`);
  } else console.log(`Webhook ${found.id} already listens to every event Pulse needs. Its signing secret is unchanged.`);
} else {
  const p = new URLSearchParams({ url, description: "Anchorium Pulse (Stripe Billing + card payments)" });
  for (const e of EVENTS) p.append("enabled_events[]", e);
  const created = await api("POST", "/v1/webhook_endpoints", p);
  console.log(`Created webhook ${created.id} → ${url}`);
  console.log(`Signing secret (set it now, it is not shown again):\n${created.secret}`);
}
