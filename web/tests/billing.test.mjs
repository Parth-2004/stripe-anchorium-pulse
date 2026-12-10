// Unit tests for the Stripe Billing model (plans, credits, the Billing Lab's expected invoices). Run: npm run test:unit
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BILLING_CURRENCIES,
  LAB,
  LAUNCH_CREDITS,
  PAYMENT_FEE,
  PLAN_FEE,
  addMonths,
  compare,
  dashboardUrl,
  expectedProInvoices,
  expectedRetainer,
  formatMoney,
  monthIndex,
  retainerRail,
} from "../src/lib/billing-model.ts";

test("every plan has a price in every billing currency", () => {
  for (const plan of ["pro", "scale"]) {
    for (const c of BILLING_CURRENCIES) {
      assert.ok(PLAN_FEE[plan][c] > 0, `${plan} fee ${c}`);
      assert.ok(PAYMENT_FEE[plan][c] > 0, `${plan} per-payment ${c}`);
    }
  }
});

test("launch credits are 20 Pro payments in each currency", () => {
  assert.equal(LAUNCH_CREDITS.eur, 20 * 23);
  assert.equal(LAUNCH_CREDITS.inr, 20 * 1500);
});

test("addMonths clamps to the month's last day like Stripe's monthly billing", () => {
  const jan31 = Date.UTC(2027, 0, 31, 10) / 1000;
  assert.equal(new Date(addMonths(jan31, 1) * 1000).toISOString(), "2027-02-28T10:00:00.000Z");
  assert.equal(new Date(addMonths(jan31, 2) * 1000).toISOString(), "2027-03-31T10:00:00.000Z");
  const dec10 = Date.UTC(2026, 11, 10, 12) / 1000;
  assert.equal(new Date(addMonths(dec10, 12) * 1000).toISOString(), "2027-12-10T12:00:00.000Z");
});

test("monthIndex counts whole billing months", () => {
  const e = Date.UTC(2026, 11, 10, 12) / 1000;
  assert.equal(monthIndex(e, e), 0);
  assert.equal(monthIndex(e, addMonths(e, 1) - 1), 0);
  assert.equal(monthIndex(e, addMonths(e, 1) + 7200), 1);
  assert.equal(monthIndex(e, addMonths(e, 12) + 7200), 12);
});

test("expected Pro invoices: fee in advance, payments in arrears, credits used up first", () => {
  const inv = expectedProInvoices();
  assert.equal(inv.length, LAB.payments.length + 1);
  assert.equal(inv[0].total, 900); // first platform fee, nothing metered yet
  // Month 1: 18 payments × €0.23 = €4.14, fully covered by €4.60 of credits.
  assert.deepEqual([inv[1].metered, inv[1].credit, inv[1].total], [414, 414, 900]);
  // Month 2: 26 × 23 = 598, only 46 of credit left.
  assert.deepEqual([inv[2].metered, inv[2].credit, inv[2].total], [598, 46, 900 + 552]);
  // After that, no credit.
  assert.equal(inv[3].credit, 0);
  assert.equal(inv[12].total, 900 + 66 * 23);
  assert.equal(inv.reduce((n, i) => n + i.credit, 0), LAUNCH_CREDITS.eur);
});

test("retainer: pilot months then full fee; rails alternate crypto/card", () => {
  assert.equal(expectedRetainer(0), 80000);
  assert.equal(expectedRetainer(2), 80000);
  assert.equal(expectedRetainer(3), 120000);
  assert.equal(expectedRetainer(11), 120000);
  assert.equal(retainerRail(0), "crypto");
  assert.equal(retainerRail(1), "card");
});

test("compare flags a missing or different invoice", () => {
  assert.equal(compare("x", 900, { id: "in_1", total: 900, status: "paid" }, "eur").ok, true);
  assert.equal(compare("x", 900, { id: "in_1", total: 1000, status: "paid" }, "eur").ok, false);
  const missing = compare("x", 900, undefined, "eur");
  assert.equal(missing.ok, false);
  assert.equal(missing.actual, null);
});

test("money formatting handles zero-decimal currencies", () => {
  assert.equal(formatMoney(900, "eur"), "€9.00");
  assert.equal(formatMoney(1400, "jpy"), "¥1,400");
  assert.equal(formatMoney(120000, "usd"), "$1,200");
});

test("dashboard links for Stripe ids", () => {
  assert.equal(dashboardUrl("sub_sched_123"), "https://dashboard.stripe.com/test/subscription_schedules/sub_sched_123");
  assert.equal(dashboardUrl("sub_123"), "https://dashboard.stripe.com/test/subscriptions/sub_123");
  assert.equal(dashboardUrl("clock_1"), "https://dashboard.stripe.com/test/test-clocks/clock_1");
  assert.equal(dashboardUrl("nope"), null);
});
