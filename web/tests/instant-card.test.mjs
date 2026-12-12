// Unit tests for Instant Pay by card (dashboard → Instant Pay → Card). Run: npm run test:unit
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  decimalToMinor,
  handleInstantCardEvent,
  instantCheckoutParams,
  parseInstantCardInput,
  recordInstantPending,
  INSTANT_FLOW,
} from "../src/lib/instant-card-core.ts";
import { handleStripeEvent } from "../src/lib/stripe-core.ts";

const ATTEMPT = "3f1c2b9e-8a7d-4c6b-9e5f-0123456789ab";
const WALLET = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const base = (over = {}) => ({ to: WALLET, amount: "50", fiat: "INR", memo: "Lunch", attempt: ATTEMPT, ...over });

// ---- request validation: the server computes minor units itself ----

test("input: a normal request parses, amount in minor units computed on the server", () => {
  const r = parseInstantCardInput(base());
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { to: WALLET, fiat: "INR", amountMinor: 5000, memo: "Lunch", attempt: ATTEMPT });
  assert.equal(parseInstantCardInput(base({ amount: "50.25", fiat: "USD" })).value.amountMinor, 5025);
  assert.equal(parseInstantCardInput(base({ amount: "1,250.5", fiat: "EUR" })).value.amountMinor, 125050);
});

test("input: decimal parsing refuses negatives, 3 decimals, exponents and junk", () => {
  for (const bad of ["-5", "5.123", "1e5", "", "abc", "5.", null, {}, "0x10", "Infinity"]) assert.equal(decimalToMinor(bad), null, String(bad));
  assert.equal(decimalToMinor("0"), 0);
  assert.equal(decimalToMinor(12.5), 1250);
});

test("input: currency allowlist, min and max amounts, memo limit, attempt key, recipient present", () => {
  assert.match(parseInstantCardInput(base({ fiat: "GBP" })).error, /INR, \$ USD or € EUR/);
  assert.match(parseInstantCardInput(base({ fiat: "inr" })).error, /INR/);
  assert.match(parseInstantCardInput(base({ amount: "49.99" })).error, /smallest card payment is ₹50/);
  assert.equal(parseInstantCardInput(base({ amount: "0.50", fiat: "USD" })).ok, true);
  assert.match(parseInstantCardInput(base({ amount: "0.49", fiat: "USD" })).error, /\$0\.49|smallest card payment is \$0\.50/);
  assert.match(parseInstantCardInput(base({ amount: "1000000" })).error, /largest card payment/);
  assert.match(parseInstantCardInput(base({ amount: "0" })).error, /Enter an amount/);
  assert.match(parseInstantCardInput(base({ memo: "é".repeat(33) })).error, /64 bytes/);
  assert.equal(parseInstantCardInput(base({ memo: "a\u0000b\nc" })).value.memo, "a b c");
  assert.match(parseInstantCardInput(base({ attempt: "not-a-uuid" })).error, /Reload/);
  assert.match(parseInstantCardInput(base({ to: "  " })).error, /wallet address/);
  assert.match(parseInstantCardInput(base({ to: 42 })).error, /wallet address/);
});

// ---- Checkout params ----

test("checkout params: one line item, export fields, flow metadata, dashboard return URLs", () => {
  const p = instantCheckoutParams(
    { recipient: WALLET, recipientLabel: null, payerWallet: null, fiat: "INR", amountMinor: 5000, memo: "Lunch" },
    "https://pulse.example",
  );
  assert.equal(p.mode, "payment");
  assert.deepEqual(p.line_items, [{ quantity: 1, price_data: { currency: "inr", unit_amount: 5000, product_data: { name: "Lunch · to 0x8ba1…BA72" } } }]);
  assert.equal(p.billing_address_collection, "required");
  assert.deepEqual(p.adaptive_pricing, { enabled: true });
  assert.deepEqual(p.metadata, { flow: "instant_pay", recipient_wallet: WALLET, memo: "Lunch" });
  assert.deepEqual(p.payment_intent_data.metadata, p.metadata);
  assert.equal(p.payment_intent_data.description, "Export of services: Lunch");
  assert.equal(p.success_url, "https://pulse.example/dashboard?tab=pay&paid=card&session={CHECKOUT_SESSION_ID}");
  assert.equal(p.cancel_url, "https://pulse.example/dashboard?tab=pay&card=cancelled");
});

test("checkout params: payer wallet and name only when known; no memo falls back to Instant Pay", () => {
  const p = instantCheckoutParams({ recipient: WALLET, recipientLabel: "parth.ai", payerWallet: "0x0000000000000000000000000000000000000001", fiat: "USD", amountMinor: 100, memo: "" }, "https://x");
  assert.deepEqual(p.metadata, { flow: "instant_pay", recipient_wallet: WALLET, recipient_name: "parth.ai", payer_wallet: "0x0000000000000000000000000000000000000001" });
  assert.equal(p.line_items[0].price_data.product_data.name, "Instant Pay · to parth.ai");
});

// ---- webhook events against a real SQLite database with every D1 migration applied ----

function d1() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args), success: true, meta: {} }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...args);
      return { results: [], success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return { sqlite, database: { prepare: (sql) => stmt(sql), batch: async () => [] } };
}

const CHECKOUT = { recipient: WALLET, recipientLabel: null, payerWallet: null, fiat: "INR", amountMinor: 5000, memo: "Lunch" };
const session = (over = {}) => ({
  id: "cs_test_instant1",
  payment_intent: "pi_1",
  payment_status: "paid",
  amount_total: 5000,
  currency: "inr",
  metadata: { flow: INSTANT_FLOW, recipient_wallet: WALLET, memo: "Lunch" },
  customer_details: { address: { country: "US" } },
  presentment_details: { presentment_amount: 59, presentment_currency: "usd" },
  ...over,
});
const evt = (type, over = {}, id = "evt_1") => ({ id, type, data: { object: session(over) } });
const rows = (sqlite) => sqlite.prepare("SELECT * FROM instant_card_payments").all();

test("webhook: pending → paid once; a replayed event changes nothing", async () => {
  const { sqlite, database } = d1();
  await recordInstantPending(database, "cs_test_instant1", CHECKOUT, "google:42", 1);
  assert.equal(rows(sqlite)[0].status, "pending");
  assert.equal(await handleInstantCardEvent(database, evt("checkout.session.completed"), 2), true);
  const first = rows(sqlite);
  assert.equal(first.length, 1);
  assert.equal(first[0].status, "paid");
  assert.equal(first[0].payer_sub, "google:42");
  assert.equal(first[0].payer_country, "US");
  assert.equal(first[0].presentment_currency, "USD");
  assert.equal(first[0].updated_at, 2);
  await handleInstantCardEvent(database, evt("checkout.session.completed"), 3); // Stripe resends the same event
  assert.deepEqual(rows(sqlite), first);
});

test("webhook: an unpaid completion waits; async success then pays", async () => {
  const { sqlite, database } = d1();
  await recordInstantPending(database, "cs_test_instant1", CHECKOUT, "google:42");
  await handleInstantCardEvent(database, evt("checkout.session.completed", { payment_status: "unpaid" }));
  assert.equal(rows(sqlite)[0].status, "pending");
  await handleInstantCardEvent(database, evt("checkout.session.async_payment_succeeded", {}, "evt_2"));
  assert.equal(rows(sqlite)[0].status, "paid");
});

test("webhook: expiry marks an unpaid session failed, and a late failure never undoes a payment", async () => {
  const { sqlite, database } = d1();
  await recordInstantPending(database, "cs_test_instant1", CHECKOUT, "google:42");
  await handleInstantCardEvent(database, evt("checkout.session.expired", { payment_status: "unpaid" }));
  assert.equal(rows(sqlite)[0].status, "failed");

  const other = d1();
  await recordInstantPending(other.database, "cs_test_instant1", CHECKOUT, "google:42");
  await handleInstantCardEvent(other.database, evt("checkout.session.completed"));
  await handleInstantCardEvent(other.database, evt("checkout.session.async_payment_failed", {}, "evt_2"));
  assert.equal(rows(other.sqlite)[0].status, "paid");
});

test("webhook: arriving before the pending row (lost write) still records the payment from the session", async () => {
  const { sqlite, database } = d1();
  await handleInstantCardEvent(database, evt("checkout.session.completed"));
  const [r] = rows(sqlite);
  assert.equal(r.status, "paid");
  assert.equal(r.recipient, WALLET);
  assert.equal(r.amount_minor, 5000);
  assert.equal(r.currency, "INR");
  assert.equal(r.payer_sub, null);
});

test("webhook: a declined card sends no completion, so nothing is marked paid", async () => {
  const { sqlite, database } = d1();
  await recordInstantPending(database, "cs_test_instant1", CHECKOUT, "google:42");
  // A decline on hosted Checkout fails a PaymentIntent but completes no session; those events aren't sessions at all.
  await handleInstantCardEvent(database, { id: "evt_pi", type: "payment_intent.payment_failed", data: { object: { id: "pi_1", metadata: { flow: INSTANT_FLOW } } } });
  assert.equal(rows(sqlite)[0].status, "pending");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM instant_card_payments WHERE status = 'paid'").get().n, 0);
});

test("isolation: link card payments ignore Instant Pay sessions, and Instant Pay ignores link sessions", async () => {
  const { sqlite, database } = d1();
  sqlite
    .prepare("INSERT INTO pay_links (id, chain_id, owner, fiat, amount_minor, note, status, created_at) VALUES ('abcdefghjk', 56, '0x0000000000000000000000000000000000000001', 'USD', 5000, 'Logo', 'open', 0)")
    .run();
  await handleStripeEvent(database, evt("checkout.session.completed"));
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM card_payments").get().n, 0);
  const link = { id: "evt_l", type: "checkout.session.completed", data: { object: session({ id: "cs_test_link", metadata: { link_id: "abcdefghjk" } }) } };
  assert.equal(await handleInstantCardEvent(database, link), false);
  assert.equal(rows(sqlite).length, 0);
  assert.equal(await handleInstantCardEvent(database, { id: "evt_c", type: "customer.created", data: { object: { id: "cus_1" } } }), false);
});
