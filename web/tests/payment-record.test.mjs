// Unit tests for logging crypto Instant Pay payments in Stripe (Payment Records). Run: npm run test:unit
import assert from "node:assert/strict";
import { test } from "node:test";
import { paymentRecordParams, usdE8ToCents, usdtWeiToCents, weiText, weiToCents } from "../src/lib/payment-record-core.ts";

const E18 = 10n ** 18n;

test("amounts: USD values come out in whole cents, rounded down", () => {
  assert.equal(usdE8ToCents(54_000_000n), 54); // $0.54
  assert.equal(usdE8ToCents(54_999_999n), 54);
  assert.equal(usdtWeiToCents(54n * 10n ** 16n), 54); // 0.54 USDT
  assert.equal(usdtWeiToCents(E18), 100);
  assert.equal(usdtWeiToCents(10n ** 16n - 1n), 0);
  // 0.0012 BNB at $449.08 = $0.5389 → 53 cents
  assert.equal(weiToCents(12n * 10n ** 14n, 44_908_000_000n), 53);
  assert.equal(weiToCents(E18, 44_908_000_000n), 44908);
});

test("weiText: exact decimal, trailing zeros trimmed", () => {
  assert.equal(weiText(1_234_500_000_000_000n), "0.0012345");
  assert.equal(weiText(5n * E18), "5");
  assert.equal(weiText(1n), "0.000000000000000001");
});

test("report_payment params: guaranteed custom payment, tx hash as reference, chain facts in metadata", () => {
  const p = paymentRecordParams({
    txHash: "0xabc",
    chainId: 56,
    tokenLabel: "USDT",
    token: "USDT",
    amountWei: 54n * 10n ** 16n,
    usdCents: 54,
    usdSource: "USDT 1:1 USD peg",
    payer: "0x1111111111111111111111111111111111111111",
    recipient: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
    blockTime: 1_800_000_000,
    payerVerified: true,
    explorerTxUrl: "https://bscscan.com/tx/0xabc",
  });
  assert.deepEqual(p.amount_requested, { currency: "usd", value: 54 });
  assert.equal(p.initiated_at, 1_800_000_000);
  assert.equal(p.outcome, "guaranteed");
  assert.deepEqual(p.guaranteed, { guaranteed_at: 1_800_000_000 });
  assert.deepEqual(p.payment_method_details, { type: "custom", custom: { display_name: "BNB Smart Chain (USDT)" } });
  assert.deepEqual(p.processor_details, { type: "custom", custom: { payment_reference: "0xabc" } });
  assert.equal(p.description, "Instant Pay on BNB Smart Chain: 0.54 USDT to 0x8ba1…BA72");
  assert.equal(p.metadata.flow, "instant_pay");
  assert.equal(p.metadata.rail, "crypto");
  assert.equal(p.metadata.token_amount, "0.54");
  assert.equal(p.metadata.pulse_account_verified, "true");
  assert.equal(p.metadata.explorer, "https://bscscan.com/tx/0xabc");
  for (const v of Object.values(p.metadata)) assert.equal(typeof v, "string"); // Stripe metadata values are strings
});
