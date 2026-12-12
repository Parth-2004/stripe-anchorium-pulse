// Lane 1: Crypto-to-UPI Street Checkout. Run: npm run test:unit
// The logic runs on node:sqlite (every migration applied) against a fake PulseCheckout that follows the contract's state
// rules and a fake Stripe Payment Records API. The real chain + Stripe are exercised by the fork end-to-end run.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { encodeFunctionData } from "viem";
import { pulseCheckoutAbi } from "../src/lib/pulse-checkout-abi.ts";
import {
  canTransition,
  checkStreetAmount,
  computeQuote,
  createDraft,
  evidence,
  expireDrafts,
  getOrderView,
  helperFeePaise,
  inrToPaise,
  LedgerError,
  maskVpa,
  ledgerBackoffMs,
  listOpenOrders,
  parseFeeBps,
  parseUpiInput,
  previewQuote,
  purgeExpiredSecrets,
  reachable,
  retryLedger,
  revealUpi,
  seal,
  streetCron,
  streetSecretKey,
  STREET_VPA_RE,
  submitUtr,
  syncFromChain,
  syncLedger,
  unseal,
  utrHashOf,
  vendorAnswer,
  vendorCommitOf,
  vendorView,
  verifyLock,
  verifySettlement,
  STREET_TRANSITIONS,
  STREET_STATUSES,
  NEEDS_CONTRACT,
  PURGE_AFTER_MS,
} from "../src/lib/street-checkout-core.ts";
import { maskVpa as appMaskVpa, VPA_RE } from "../src/lib/upi.ts";

const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = `0x${"0".repeat(64)}`;
const CHECKOUT = "0xc0ffee0000000000000000000000000000000001";
const USDT = "0x55d398326f99059ff775485246999027b3197955";
const TRAVELER = "0x1111111111111111111111111111111111111111";
const HELPER = "0x2222222222222222222222222222222222222222";
const HELPER2 = "0x3333333333333333333333333333333333333333";
const STRANGER = "0x4444444444444444444444444444444444444444";
const ARBITER = "0x5555555555555555555555555555555555555555";
const as = (wallet) => ({ sub: `wallet:${wallet}`, wallet });
const T = as(TRAVELER);
const H = as(HELPER);
const VPA = "ravi.tea@okaxis";
const SHOP = "Ravi Tea Stall";
const UTR = "412345678901";
const QR = `upi://pay?pa=${VPA}&pn=Ravi%20Tea%20Stall&am=450.00&cu=INR`;
const PRICES = { inrPerUsdE8: 8_850_000_000n, bnbUsdE8: 60_000_000_000n, fxSource: "test fx", bnbSource: "Chainlink BNB/USD" };
const MAX = 25n * 10n ** 8n;

// ───────── harness ─────────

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

/** PulseCheckout, as far as the API can see it: getOrder, mined transactions with decoded logs, and the views. */
class FakeChain {
  constructor(clock) {
    this.clock = clock;
    this.address = CHECKOUT;
    this.usdt = USDT;
    this.orders = new Map();
    this.txs = new Map();
    this.holders = new Set([HELPER, HELPER2]);
    this.n = 0;
    this.block = 1000n;
    this.owedMap = new Map();
    this.calls = { getOrder: 0 };
  }
  async getTx(h) {
    return this.txs.get(h.toLowerCase()) ?? null;
  }
  async getOrder(id) {
    this.calls.getOrder++;
    const o = this.orders.get(id);
    if (!o) return { status: 0, buyer: ZERO, helper: ZERO, token: ZERO, amount: 0n, fee: 0n, bond: 0n, fiatMinor: 0n, vendorCommit: ZERO_HASH, utrHash: ZERO_HASH, acceptBy: 0, payBy: 0, confirmBy: 0, resolveBy: 0 };
    return { ...o };
  }
  async isAgentHolder(a) {
    return this.holders.has(a.toLowerCase());
  }
  async helperStats() {
    return { registered: true, completedCount: 3, lostDisputes: 0, handle: "helper" };
  }
  async owed(t, a) {
    return this.owedMap.get(`${t}:${a}`.toLowerCase()) ?? 0n;
  }
  async arbiter() {
    return ARBITER;
  }
  async maxOrderUsdE8() {
    return MAX;
  }
  async findEvent(name, id) {
    for (const tx of this.txs.values()) {
      const l = tx.logs.find((x) => x.name === name && x.args.id === id);
      if (l) return { txHash: tx.hash, blockNumber: tx.blockNumber, blockTime: tx.blockTime, args: l.args };
    }
    return null;
  }
  now() {
    return Math.floor(this.clock.t / 1000);
  }
  tx(from, logs, ok = true) {
    this.clock.t += 15_000;
    this.block++;
    const hash = `0x${(++this.n).toString(16).padStart(64, "0")}`;
    const t = { hash, ok, from, to: this.address, blockNumber: this.block, blockTime: this.now(), logs };
    this.txs.set(hash, t);
    return t;
  }
  create(buyer, lock, over = {}) {
    const id = BigInt(this.orders.size + 1);
    const o = {
      status: 1,
      buyer,
      helper: ZERO,
      token: lock.token,
      amount: BigInt(lock.amountWei),
      fee: BigInt(lock.feeWei),
      bond: BigInt(lock.amountWei),
      fiatMinor: BigInt(lock.fiatMinor),
      vendorCommit: lock.vendorCommit,
      utrHash: ZERO_HASH,
      acceptBy: lock.acceptBy,
      payBy: 0,
      confirmBy: 0,
      resolveBy: 0,
      ...over,
    };
    this.orders.set(id, o);
    return this.tx(buyer, [{ name: "OrderCreated", args: { id, buyer, token: o.token, amount: o.amount, fee: o.fee, bond: o.bond, fiatMinor: o.fiatMinor, vendorCommit: o.vendorCommit, acceptBy: BigInt(o.acceptBy) } }]);
  }
  accept(id, helper) {
    const o = this.orders.get(id);
    Object.assign(o, { status: 2, helper, payBy: this.now() + 15 + 900 });
    return this.tx(helper, [{ name: "OrderAccepted", args: { id, buyer: o.buyer, helper, bond: o.bond, payBy: BigInt(o.payBy) } }]);
  }
  markPaid(id, helper, utrHash) {
    const o = this.orders.get(id);
    Object.assign(o, { status: 3, utrHash, confirmBy: this.now() + 15 + 3600 });
    return this.tx(helper, [{ name: "OrderPaid", args: { id, buyer: o.buyer, helper, utrHash, confirmBy: BigInt(o.confirmBy) } }]);
  }
  complete(id, from, by) {
    const o = this.orders.get(id);
    o.status = 4;
    return this.tx(from, [{ name: "OrderCompleted", args: { id, buyer: o.buyer, helper: o.helper, payout: o.amount + o.fee + o.bond, by } }]);
  }
  lapse(id, reopen = true) {
    const o = this.orders.get(id);
    const helper = o.helper;
    Object.assign(o, { status: reopen ? 1 : 5, helper: ZERO, payBy: 0 });
    const logs = [{ name: "OrderLapsed", args: { id, buyer: o.buyer, helper, penalty: o.bond / 10n, reopened: reopen } }];
    if (!reopen) logs.push({ name: "OrderCancelled", args: { id, buyer: o.buyer, helper, reason: 2 } });
    return this.tx(STRANGER, logs);
  }
  dispute(id) {
    const o = this.orders.get(id);
    Object.assign(o, { status: 6, resolveBy: this.now() + 15 + 72 * 3600 });
    return this.tx(o.buyer, [{ name: "OrderDisputed", args: { id, buyer: o.buyer, helper: o.helper, resolveBy: BigInt(o.resolveBy) } }]);
  }
  refund(id, byArbiter) {
    const o = this.orders.get(id);
    o.status = 7;
    return this.tx(byArbiter ? ARBITER : STRANGER, [{ name: "OrderRefunded", args: { id, buyer: o.buyer, helper: o.helper, toBuyer: o.amount + o.fee, byArbiter } }]);
  }
}

class FakeLedger {
  constructor() {
    this.calls = [];
    this.fail = [];
    this.ids = new Map();
  }
  async reportPayment(params, key) {
    this.calls.push({ kind: "payment", params, key });
    const f = this.fail.shift();
    if (f) throw f;
    if (!this.ids.has(key)) this.ids.set(key, `pr_test_${this.ids.size + 1}`);
    return { id: this.ids.get(key) };
  }
  async reportRefund(recordId, params, key) {
    this.calls.push({ kind: "refund", recordId, params, key });
    return { id: recordId };
  }
}

async function setup({ chain = true, ledger = true } = {}) {
  const { sqlite, database } = d1();
  const clock = { t: 1_800_000_000_000 };
  const fc = chain ? new FakeChain(clock) : null;
  const fl = ledger ? new FakeLedger() : null;
  const deps = { db: database, chainId: 56, chain: fc, ledger: fl, key: await streetSecretKey("unit-test-secret"), now: () => clock.t };
  return { sqlite, deps, fc, fl, clock };
}

async function draft(env, over = {}) {
  const r = await createDraft(env.deps, T, { qr: QR, token: "USDT", area: "Colaba, Mumbai", ...over }, PRICES, MAX);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

async function lockedOrder(env, over = {}) {
  const d = await draft(env, over);
  const tx = env.fc.create(TRAVELER, d.lock);
  const v = await verifyLock(env.deps, T, d.order.id, { txHash: tx.hash });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return { id: d.order.id, lock: d.lock, onchainId: BigInt(v.body.order.onchainId), lockTx: tx };
}

async function paidOrder(env) {
  const o = await lockedOrder(env);
  env.fc.accept(o.onchainId, HELPER);
  const p1 = await submitUtr(env.deps, H, o.id, { utr: UTR });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  const paidTx = env.fc.markPaid(o.onchainId, HELPER, p1.body.utrHash);
  const p2 = await submitUtr(env.deps, H, o.id, { txHash: paidTx.hash });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  assert.equal(p2.body.order.status, "UPI_PAID");
  return { ...o, utrHash: p1.body.utrHash, paidTx };
}

const row = (env, id) => env.sqlite.prepare("SELECT * FROM street_orders WHERE id = ?").get(id);
const secrets = (env, id) => env.sqlite.prepare("SELECT * FROM street_order_secrets WHERE order_id = ?").get(id);
const events = (env, id) => env.sqlite.prepare("SELECT kind FROM street_order_events WHERE order_id = ? ORDER BY id").all(id).map((e) => e.kind);
const hexOf = (s) => Buffer.from(s, "utf8").toString("hex");

// ───────── UPI QR parser ─────────

test("QR parser: Paytm, PhonePe and Google Pay style UPI QRs and a typed UPI ID", () => {
  const paytm = parseUpiInput("upi://pay?pa=paytmqr2810050501011x9q7tj@paytm&pn=Paytm%20Merchant&mc=5499&tr=12345&am=120&cu=INR&tn=Payment");
  assert.deepEqual(paytm.value, { vpa: "paytmqr2810050501011x9q7tj@paytm", name: "Paytm Merchant", amountPaise: 12000, source: "qr" });
  const phonepe = parseUpiInput("upi://pay?pa=Q123456789@ybl&pn=SHARMA+GENERAL+STORE&mc=5411&mode=02&purpose=00");
  assert.deepEqual(phonepe.value, { vpa: "q123456789@ybl", name: "SHARMA GENERAL STORE", amountPaise: null, source: "qr" });
  const gpay = parseUpiInput("UPI://PAY?PA=ravi.tea@okaxis&PN=Ravi Tea&AM=450.50&CU=inr");
  assert.deepEqual(gpay.value, { vpa: "ravi.tea@okaxis", name: "Ravi Tea", amountPaise: 45050, source: "qr" });
  const bhim = parseUpiInput("upi://pay?pa=shop@upi&am=&cu=INR");
  assert.equal(bhim.value.amountPaise, null);
  assert.deepEqual(parseUpiInput("  Ravi.Tea@OKAXIS ").value, { vpa: "ravi.tea@okaxis", name: null, amountPaise: null, source: "upi_id" });
});

test("QR parser: missing fields, malformed UPI IDs, wrong currency and other schemes are refused", () => {
  assert.match(parseUpiInput("upi://pay?pn=Shop&am=10").error, /no UPI ID/);
  assert.match(parseUpiInput("upi://pay?pa=no-at-sign&am=10").error, /isn't valid/);
  assert.match(parseUpiInput("upi://pay?pa=a@1bank").error, /isn't valid/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&cu=USD&am=10").error, /USD, not rupees/);
  assert.match(parseUpiInput("https://example.com/?pa=shop@okaxis").error, /isn't a UPI payment QR/);
  assert.match(parseUpiInput("upi://mandate?pa=shop@okaxis").error, /isn't a UPI payment QR/);
  assert.match(parseUpiInput("hello").error, /isn't a UPI ID/);
  assert.match(parseUpiInput("").error, /Scan the shop's UPI QR/);
  assert.match(parseUpiInput(42).error, /Scan the shop's UPI QR/);
  assert.equal(parseUpiInput(`upi://pay?pa=shop@okaxis&pn=${"x".repeat(3000)}`).ok, false);
  // Control characters and markup are stripped from the shop name.
  assert.equal(parseUpiInput("upi://pay?pa=shop@okaxis&pn=%3Cb%3EBad%0AName%3C%2Fb%3E").value.name, "b Bad Name /b");
});

test("QR parser: amounts ≤ ₹0, over ₹2,000, under ₹10 or malformed are refused", () => {
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=0").error, /more than ₹0/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=0.00").error, /more than ₹0/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=-5").error, /amount in this QR isn't valid/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=2000.01").error, /capped at ₹2,000/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=99999").error, /capped at ₹2,000/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=9.99").error, /smallest order is ₹10/);
  assert.match(parseUpiInput("upi://pay?pa=shop@okaxis&am=1e3").error, /amount in this QR isn't valid/);
  assert.equal(parseUpiInput("upi://pay?pa=shop@okaxis&am=2000").value.amountPaise, 200_000);
  assert.equal(parseUpiInput("upi://pay?pa=shop@okaxis&am=10").value.amountPaise, 1_000);
  for (const bad of ["-1", "1.234", "abc", "", null, {}, "1e5", "0x10"]) assert.equal(inrToPaise(bad), null, String(bad));
  assert.equal(checkStreetAmount(null), "Enter the amount in rupees, like 250 or 250.50.");
  assert.equal(inrToPaise("1,250.5"), 125_050);
});

test("the UPI ID rule and masking match the app's own (upi.ts)", () => {
  assert.equal(STREET_VPA_RE.source, VPA_RE.source);
  for (const v of [VPA, "ab@ybl", "abc@okhdfc", "averyveryverylonghandle@paytm"]) assert.equal(maskVpa(v), appMaskVpa(v), v);
});

// ───────── fee + quote ─────────

test("fee: 1–2 %, at least ₹5; bounds enforced", () => {
  assert.equal(helperFeePaise(1_000, 150), 500); // ₹10 → ₹5 minimum
  assert.equal(helperFeePaise(45_000, 150), 675); // ₹450 → ₹6.75
  assert.equal(helperFeePaise(200_000, 200), 4_000); // ₹2,000 at 2 % → ₹40
  assert.equal(parseFeeBps(undefined), 150);
  assert.equal(parseFeeBps("100"), 100);
  assert.equal(parseFeeBps(200), 200);
  for (const bad of [99, 201, 0, -1, 1.5, "abc", "300"]) assert.equal(parseFeeBps(bad), null, String(bad));
});

test("quote: exact USDT and BNB amounts, rounded up, within the contract's cap and fee rule", () => {
  const usdt = computeQuote({ amountPaise: 45_000, feeBps: 150, token: "USDT" }, PRICES, 1000, MAX).value;
  // ₹450 / 88.5 = $5.08474577 (rounded up to 8 decimals) → 18-decimal USDT
  assert.equal(usdt.usdE8, "508474577");
  assert.equal(usdt.amountWei, "5084745770000000000");
  assert.equal(usdt.feeWei, "76271190000000000"); // ₹6.75
  assert.equal(usdt.totalWei, (5084745770000000000n + 76271190000000000n).toString());
  assert.equal(usdt.expiresAt, 1120);
  assert.deepEqual(usdt.cardFeePaise, { low: 1350, high: 3600 });
  const bnb = computeQuote({ amountPaise: 45_000, feeBps: 150, token: "NATIVE" }, PRICES, 1000, MAX).value;
  assert.equal(bnb.amountWei, ((508474577n * 10n ** 18n + 60_000_000_000n - 1n) / 60_000_000_000n).toString());
  assert.equal(bnb.coin, "BNB");
  // ₹10 + ₹5: the fee is clamped so fee × 2 ≤ amount (PulseCheckout's 50 % rule), never 1 wei over.
  const tiny = computeQuote({ amountPaise: 1_000, feeBps: 100, token: "USDT" }, PRICES, 0, MAX).value;
  assert.ok(BigInt(tiny.feeWei) * 2n <= BigInt(tiny.amountWei));
  // Over the contract's $25 cap (a weak rupee): refused before anything is locked.
  assert.match(computeQuote({ amountPaise: 200_000, feeBps: 150, token: "USDT" }, { ...PRICES, inrPerUsdE8: 7_000_000_000n }, 0, MAX).error, /cap per order/);
  assert.match(computeQuote({ amountPaise: 45_000, feeBps: 150, token: "NATIVE" }, { ...PRICES, bnbUsdE8: null }, 0, MAX).error, /BNB price is unavailable/);
  assert.match(computeQuote({ amountPaise: 200_001, feeBps: 150, token: "USDT" }, PRICES, 0, MAX).error, /capped at ₹2,000/);
});

// ───────── hashes, sealing, privacy ─────────

test("hashes are salted: the same UPI ID / UTR gives a different hash per order salt", () => {
  const s1 = `0x${"11".repeat(32)}`;
  const s2 = `0x${"22".repeat(32)}`;
  assert.notEqual(vendorCommitOf(s1, VPA), vendorCommitOf(s2, VPA));
  assert.equal(vendorCommitOf(s1, "Ravi.Tea@OKAXIS"), vendorCommitOf(s1, VPA), "normalised before hashing");
  assert.notEqual(utrHashOf(1n, UTR, s1), utrHashOf(1n, UTR, s2));
  assert.notEqual(utrHashOf(1n, UTR, s1), utrHashOf(2n, UTR, s1));
});

test("sealed secrets: AES-GCM round trip, no plaintext at rest, wrong key fails", async () => {
  const key = await streetSecretKey("k1");
  const sealed = await seal(key, VPA);
  assert.match(sealed, /^v1\./);
  assert.ok(!sealed.includes("ravi"));
  assert.equal(await unseal(key, sealed), VPA);
  assert.notEqual(await seal(key, VPA), sealed, "fresh IV each time");
  await assert.rejects(unseal(await streetSecretKey("k2"), sealed));
});

test("privacy: no plaintext UPI ID or UTR in on-chain calldata, the database's order rows, open orders or Stripe metadata", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const lock = o.lock;
  const createData = encodeFunctionData({
    abi: pulseCheckoutAbi,
    functionName: "createOrder",
    args: [lock.token, BigInt(lock.amountWei), BigInt(lock.feeWei), BigInt(lock.fiatMinor), lock.vendorCommit, BigInt(lock.acceptBy)],
  }).toLowerCase();
  const paidData = encodeFunctionData({ abi: pulseCheckoutAbi, functionName: "markPaid", args: [o.onchainId, o.utrHash] }).toLowerCase();
  for (const data of [createData, paidData]) {
    assert.ok(!data.includes(hexOf(VPA)), "UPI ID bytes in calldata");
    assert.ok(!data.includes(hexOf(SHOP)), "shop name bytes in calldata");
    assert.ok(!data.includes(hexOf(UTR)), "UTR digits as text in calldata");
    assert.ok(!data.includes(BigInt(UTR).toString(16).padStart(64, "0")), "UTR as a number in calldata");
  }
  const orderJson = JSON.stringify(row(env, o.id)).toLowerCase();
  assert.ok(!orderJson.includes(VPA) && !orderJson.includes(UTR) && !orderJson.includes("ravi tea"));
  const s = secrets(env, o.id);
  for (const v of [s.upi_id, s.merchant_name, s.salt, s.utr]) assert.match(v, /^v1\./, "every secret sealed");
  assert.ok(!JSON.stringify(s).includes(VPA) && !JSON.stringify(s).includes(UTR));
  const events = JSON.stringify(env.sqlite.prepare("SELECT * FROM street_order_events").all());
  assert.ok(!events.includes(VPA) && !events.includes(UTR), "audit timeline has no PII");
  env.fc.complete(o.onchainId, TRAVELER, 0n);
  const settleTx = [...env.fc.txs.values()].at(-1);
  await verifySettlement(env.deps, T, o.id, { txHash: settleTx.hash });
  const sent = JSON.stringify(env.fl.calls);
  assert.ok(!sent.includes(VPA) && !sent.includes(UTR) && !sent.toLowerCase().includes("ravi tea"), "Stripe never sees the UPI ID, UTR or shop name");
});

// ───────── state machine ─────────

test("state graph: allowed steps only; terminal states go nowhere", () => {
  assert.ok(canTransition("DRAFT", "LOCKED"));
  assert.ok(canTransition("ACCEPTED", "LOCKED"), "lapse reopens");
  assert.ok(!canTransition("LOCKED", "UPI_PAID"));
  assert.ok(reachable("LOCKED", "SETTLED"), "the chain may be several steps ahead");
  assert.ok(!reachable("SETTLED", "DISPUTED"));
  assert.ok(!reachable("UPI_PAID", "LOCKED"));
  assert.ok(!reachable("CANCELLED", "LOCKED"));
  assert.ok(!reachable("DRAFT", "DISPUTED") === false);
  for (const s of ["SETTLED", "REFUNDED", "NEUTRAL_REFUND", "CANCELLED", "EXPIRED"]) assert.deepEqual(STREET_TRANSITIONS[s], []);
  assert.equal(Object.keys(STREET_TRANSITIONS).length, STREET_STATUSES.length);
});

test("invalid transitions answer 409; bad UTRs answer 400", async () => {
  const env = await setup();
  const d = await draft(env);
  // No on-chain order yet: no UTR, no settlement.
  assert.equal((await submitUtr(env.deps, H, d.order.id, { utr: UTR })).status, 409);
  assert.equal((await verifySettlement(env.deps, T, d.order.id, { txHash: `0x${"ab".repeat(32)}` })).status, 409);
  const tx = env.fc.create(TRAVELER, d.lock);
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: tx.hash })).status, 200);
  // Same tx again: idempotent. Another tx: 409.
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: tx.hash })).body.already, true);
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: `0x${"cd".repeat(32)}` })).status, 409);
  // LOCKED (nobody accepted): no UTR yet.
  const r = await submitUtr(env.deps, H, d.order.id, { utr: UTR });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /LOCKED/);
  // Accepted: a UTR must be exactly 12 digits.
  env.fc.accept(1n, HELPER);
  for (const bad of ["41234567890", "4123456789012", "41234567890A", "4123 4567 8901", "", undefined]) {
    assert.equal((await submitUtr(env.deps, H, d.order.id, { utr: bad })).status, 400, String(bad));
  }
  assert.equal((await submitUtr(env.deps, as(STRANGER), d.order.id, { utr: UTR })).status, 403);
  assert.equal((await submitUtr(env.deps, H, d.order.id, { utr: UTR })).status, 200);
  // A settlement claim for an order that hasn't settled on-chain.
  const notDone = await verifySettlement(env.deps, T, d.order.id, { txHash: tx.hash });
  assert.equal(notDone.status, 400);
});

test("verify-lock refuses a lock that doesn't match the quote, an expired quote, another wallet's tx and a failed tx", async () => {
  const env = await setup();
  const d = await draft(env);
  const wrongAmount = env.fc.create(TRAVELER, { ...d.lock, amountWei: "1" });
  assert.match((await verifyLock(env.deps, T, d.order.id, { txHash: wrongAmount.hash })).body.error, /doesn't match this order's quote/);
  const wrongCommit = env.fc.create(TRAVELER, { ...d.lock, vendorCommit: `0x${"99".repeat(32)}` });
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: wrongCommit.hash })).status, 409);
  const otherBuyer = env.fc.create(STRANGER, d.lock);
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: otherBuyer.hash })).status, 409);
  assert.equal((await verifyLock(env.deps, as(STRANGER), d.order.id, { txHash: otherBuyer.hash })).status, 404, "only the traveler");
  assert.equal((await verifyLock(env.deps, null, d.order.id, { txHash: otherBuyer.hash })).status, 401);
  const failed = env.fc.tx(TRAVELER, [], false);
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: failed.hash })).status, 400);
  assert.equal((await verifyLock(env.deps, T, d.order.id, { txHash: `0x${"ee".repeat(32)}` })).status, 404, "not mined yet");
  env.clock.t += (120 + 301) * 1000;
  const late = env.fc.create(TRAVELER, d.lock);
  const r = await verifyLock(env.deps, T, d.order.id, { txHash: late.hash });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /expired quote/);
  assert.equal(row(env, d.order.id).status, "DRAFT");
});

// ───────── reveal gate ─────────

test("reveal-upi: 401 without a wallet session, 403 before the bond is locked, 403 for any other wallet, 200 for the bonded helper", async () => {
  const env = await setup();
  const o = await lockedOrder(env);
  assert.equal((await revealUpi(env.deps, null, o.id)).status, 401);
  assert.equal((await revealUpi(env.deps, { sub: "google:1", wallet: null }, o.id)).status, 401, "OAuth sign-in has no signed wallet");
  // LOCKED: no helper has bonded yet, not even the would-be helper.
  const early = await revealUpi(env.deps, H, o.id);
  assert.equal(early.status, 403);
  assert.ok(!JSON.stringify(early.body).includes(VPA));
  // The open-orders list never carries shop details.
  const open = await listOpenOrders(env.deps);
  assert.equal(open.body.orders.length, 1);
  const listed = JSON.stringify(open.body);
  assert.ok(!listed.includes(VPA) && !listed.toLowerCase().includes("ravi tea") && !listed.includes("upiHash"));
  assert.equal(open.body.orders[0].area, "Colaba, Mumbai");
  env.fc.accept(o.onchainId, HELPER);
  for (const w of [TRAVELER, HELPER2, STRANGER, ARBITER]) assert.equal((await revealUpi(env.deps, as(w), o.id)).status, 403, w);
  const ok = await revealUpi(env.deps, H, o.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.upiId, VPA);
  assert.equal(ok.body.merchantName, SHOP);
  assert.equal(ok.body.upiLink, "upi://pay?pa=ravi.tea%40okaxis&pn=Ravi%20Tea%20Stall&am=450.00&cu=INR&tn=Pulse%20" + o.id);
  assert.equal(ok.body.upiDeadline, env.fc.orders.get(o.onchainId).payBy);
  assert.equal(row(env, o.id).status, "ACCEPTED");
  // An Agent ID that was given up since: refused.
  env.fc.holders.delete(HELPER);
  assert.equal((await revealUpi(env.deps, H, o.id)).status, 403);
});

// ───────── happy path + Stripe ledger ─────────

test("happy path: DRAFT → LOCKED → ACCEPTED → UPI_PAID → SETTLED, Stripe report_payment with the exact payload once", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const lockTime = row(env, o.id).lock_block_time;
  const settleTx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  const r = await verifySettlement(env.deps, T, o.id, { txHash: settleTx.hash });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.order.status, "SETTLED");
  assert.equal(r.body.order.settledBy, "BUYER_CONFIRM");
  assert.equal(r.body.order.ledger.status, "SYNCED");
  assert.equal(r.body.order.ledger.paymentRecordId, "pr_test_1");
  assert.equal(env.fl.calls.length, 1);
  const [call] = env.fl.calls;
  assert.equal(call.key, `street_checkout_settle_${o.id}_${settleTx.hash}`);
  assert.deepEqual(call.params, {
    amount_requested: { currency: "inr", value: 45_000 },
    initiated_at: lockTime,
    outcome: "guaranteed",
    guaranteed: { guaranteed_at: settleTx.blockTime },
    payment_method_details: { type: "custom", custom: { display_name: "Anchorium Pulse Crypto-to-UPI (BSC)" } },
    processor_details: { type: "custom", custom: { payment_reference: settleTx.hash } },
    metadata: { flow: "lane1_crypto_to_upi", order_id: o.id, chain: "bsc_mainnet", token: "USDT", helper_fee_inr: "6.75", upi_hash: row(env, o.id).upi_hash },
  });
  // Duplicate settlement callbacks, the cron and a manual sync: never a second report.
  assert.equal((await verifySettlement(env.deps, T, o.id, { txHash: settleTx.hash })).body.already, true);
  assert.equal((await verifySettlement(env.deps, H, o.id, { txHash: settleTx.hash })).status, 200);
  await retryLedger(env.deps);
  await streetCron(env.deps);
  assert.equal(env.fl.calls.length, 1);
  assert.equal(env.sqlite.prepare("SELECT count(*) AS n FROM stripe_ledger_sync").get().n, 1);
  assert.deepEqual(events(env, o.id), ["DRAFTED", "LOCKED", "ACCEPTED", "UTR_PREPARED", "UPI_PAID", "SETTLED", "LEDGER_SYNCED"]);
  // A different "settlement" tx for an already-settled order.
  assert.equal((await verifySettlement(env.deps, T, o.id, { txHash: o.paidTx.hash })).status, 409);
  // 30-day purge is scheduled on settlement.
  assert.equal(secrets(env, o.id).purge_at, row(env, o.id).purge_at);
  assert.ok(Math.abs(row(env, o.id).purge_at - (env.clock.t + PURGE_AFTER_MS)) < 60_000);
});

test("a custom payment method type (cpmt_…) replaces the display name, as Stripe allows only one of them", async () => {
  const env = await setup();
  env.deps.paymentMethodType = "cpmt_123abc";
  const o = await paidOrder(env);
  const tx = env.fc.complete(o.onchainId, HELPER, 1n);
  await verifySettlement(env.deps, H, o.id, { txHash: tx.hash });
  assert.deepEqual(env.fl.calls[0].params.payment_method_details, { type: "custom", custom: { type: "cpmt_123abc" } });
  assert.equal(row(env, o.id).settled_by, "FINALIZE");
});

test("Stripe down at settlement: the order still settles, sync goes PENDING_RETRY, the cron retries with backoff and the same key", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  env.fl.fail.push(new LedgerError("Stripe 503: overloaded", true, 503));
  const tx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  const r = await verifySettlement(env.deps, T, o.id, { txHash: tx.hash });
  assert.equal(r.status, 200);
  assert.equal(r.body.order.status, "SETTLED");
  assert.equal(r.body.order.ledger.status, "PENDING_RETRY");
  const s1 = env.sqlite.prepare("SELECT * FROM stripe_ledger_sync").get();
  assert.equal(s1.status, "PENDING_RETRY");
  assert.equal(s1.attempts, 1);
  assert.equal(s1.next_attempt_at, env.clock.t + ledgerBackoffMs(1));
  // Not due yet: nothing is sent.
  assert.equal(await retryLedger(env.deps), 0);
  assert.equal(env.fl.calls.length, 1);
  env.clock.t += ledgerBackoffMs(1) + 1;
  await streetCron(env.deps);
  assert.equal(env.fl.calls.length, 2);
  assert.equal(env.fl.calls[0].key, env.fl.calls[1].key, "same idempotency key on retry");
  assert.equal(row(env, o.id).stripe_sync_status, "SYNCED");
  assert.equal(row(env, o.id).stripe_payment_record_id, "pr_test_1");
  assert.deepEqual(events(env, o.id).slice(-3), ["SETTLED", "LEDGER_RETRY", "LEDGER_SYNCED"]);
  assert.deepEqual([ledgerBackoffMs(1), ledgerBackoffMs(2), ledgerBackoffMs(3), ledgerBackoffMs(30)], [60_000, 120_000, 240_000, 6 * 3_600_000]);
});

test("a block time ahead of the clock is reported as the time we saw it, with the same body on every retry", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const tx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  tx.blockTime += 3_600; // the chain says an hour from now; Stripe refuses future timestamps
  env.fl.fail.push(new LedgerError("Stripe 503", true, 503));
  const seenAt = Math.floor(env.clock.t / 1000);
  await verifySettlement(env.deps, T, o.id, { txHash: tx.hash });
  assert.equal(row(env, o.id).settle_block_time, tx.blockTime, "the database keeps the real block time");
  env.clock.t += ledgerBackoffMs(1) + 1;
  await retryLedger(env.deps);
  assert.equal(env.fl.calls.length, 2);
  assert.deepEqual(env.fl.calls[0].params, env.fl.calls[1].params, "identical body for the same idempotency key");
  assert.equal(env.fl.calls[1].params.guaranteed.guaranteed_at, seenAt);
  assert.ok(env.fl.calls[1].params.initiated_at <= seenAt);
  assert.equal(row(env, o.id).stripe_sync_status, "SYNCED");
});

test("a permanent Stripe error (4xx) is FAILED, not retried forever; no Stripe configured waits in PENDING_RETRY", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  env.fl.fail.push(new LedgerError("Stripe 400: bad param", false, 400));
  const tx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  await verifySettlement(env.deps, T, o.id, { txHash: tx.hash });
  assert.equal(row(env, o.id).stripe_sync_status, "FAILED");
  env.clock.t += 86_400_000;
  await retryLedger(env.deps);
  assert.equal(env.fl.calls.length, 1);

  const env2 = await setup({ ledger: false });
  const o2 = await paidOrder(env2);
  const tx2 = env2.fc.complete(o2.onchainId, TRAVELER, 0n);
  const r = await verifySettlement(env2.deps, T, o2.id, { txHash: tx2.hash });
  assert.equal(r.body.order.status, "SETTLED");
  assert.equal(row(env2, o2.id).stripe_sync_status, "PENDING_RETRY");
  assert.equal(env2.sqlite.prepare("SELECT last_error FROM stripe_ledger_sync").get().last_error, "Stripe is not configured");
});

test("report_refund: only for a payment already in Stripe, with its own idempotency key", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const tx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  await verifySettlement(env.deps, T, o.id, { txHash: tx.hash });
  // PulseCheckout can't refund a COMPLETED order; simulate the hypothetical case directly in the database.
  env.sqlite.prepare("UPDATE street_orders SET refund_tx = ? WHERE id = ?").run(`0x${"fe".repeat(32)}`, o.id);
  const r = await syncLedger(env.deps, o.id, "refund");
  assert.equal(r.status, "SYNCED");
  const call = env.fl.calls.at(-1);
  assert.equal(call.kind, "refund");
  assert.equal(call.recordId, "pr_test_1");
  assert.equal(call.key, `street_checkout_refund_${o.id}_0x${"fe".repeat(32)}`);
  assert.deepEqual(call.params.amount, { currency: "inr", value: 45_000 });
  assert.equal(call.params.outcome, "refunded");
  assert.deepEqual(call.params.processor_details, { type: "custom", custom: { refund_reference: `0x${"fe".repeat(32)}` } });
  assert.equal((await syncLedger(env.deps, o.id, "refund")).status, "SYNCED");
  assert.equal(env.fl.calls.filter((c) => c.kind === "refund").length, 1);
  // A dispute refund of an order that never reached Stripe: nothing to refund there.
  const env2 = await setup();
  const o2 = await paidOrder(env2);
  env2.fc.dispute(o2.onchainId);
  env2.fc.refund(o2.onchainId, true);
  await syncFromChain(env2.deps, T, o2.id, {});
  assert.equal(row(env2, o2.id).status, "REFUNDED");
  assert.equal(env2.fl.calls.length, 0);
});

// ───────── exception paths ─────────

test("lapse: the helper misses the 15-minute window → LOCKED again for another helper; the old helper loses the UPI ID", async () => {
  const env = await setup();
  const o = await lockedOrder(env);
  env.fc.accept(o.onchainId, HELPER);
  await syncFromChain(env.deps, T, o.id, {});
  const firstToken = (await getOrderView(env.deps, T, o.id)).body.order.vendorConfirm.token;
  assert.match(firstToken, /^[0-9a-f]{48}$/);
  const lapseTx = env.fc.lapse(o.onchainId, true);
  const r = await syncFromChain(env.deps, as(STRANGER), o.id, { txHash: lapseTx.hash });
  assert.equal(r.status, 200);
  assert.equal(row(env, o.id).status, "LOCKED");
  assert.equal(row(env, o.id).helper, null);
  assert.ok(events(env, o.id).includes("LAPSED"));
  assert.equal((await revealUpi(env.deps, H, o.id)).status, 403);
  assert.equal((await vendorView(env.deps, firstToken)).status, 404, "the old vendor link is gone");
  // Another helper picks it up: a fresh vendor link.
  env.fc.accept(o.onchainId, HELPER2);
  assert.equal((await revealUpi(env.deps, as(HELPER2), o.id)).status, 200);
  const second = (await getOrderView(env.deps, T, o.id)).body.order.vendorConfirm.token;
  assert.notEqual(second, firstToken);
  // A lapse after acceptBy refunds the traveler instead: CANCELLED.
  env.fc.lapse(o.onchainId, false);
  await syncFromChain(env.deps, T, o.id, {});
  assert.equal(row(env, o.id).status, "CANCELLED");
  assert.ok(row(env, o.id).purge_at);
});

test("dispute: arbiter rules for the traveler → REFUNDED; neutral 72 h timeout → NEUTRAL_REFUND; evidence is masked and private", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const token = (await getOrderView(env.deps, T, o.id)).body.order.vendorConfirm.token;
  assert.equal((await vendorAnswer(env.deps, token, { received: false })).status, 200);
  const d = env.fc.dispute(o.onchainId);
  await syncFromChain(env.deps, T, o.id, { txHash: d.hash });
  assert.equal(row(env, o.id).status, "DISPUTED");
  const ev = await evidence(env.deps, as(ARBITER), o.id);
  assert.equal(ev.status, 200);
  assert.equal(ev.body.utrMasked, "••••••••8901");
  assert.deepEqual(ev.body.vendor.answer, "NOT_RECEIVED");
  assert.ok(ev.body.timeline.some((e) => e.kind === "DISPUTED"));
  assert.ok(!JSON.stringify(ev.body).includes(UTR) && !JSON.stringify(ev.body).includes(VPA));
  assert.equal((await evidence(env.deps, as(STRANGER), o.id)).status, 403);
  assert.equal((await evidence(env.deps, null, o.id)).status, 403);
  assert.equal((await evidence(env.deps, H, o.id)).status, 200);
  const refundTx = env.fc.refund(o.onchainId, true);
  await syncFromChain(env.deps, as(ARBITER), o.id, { txHash: refundTx.hash });
  assert.equal(row(env, o.id).status, "REFUNDED");
  assert.equal(row(env, o.id).refund_tx, refundTx.hash);

  const env2 = await setup();
  const o2 = await paidOrder(env2);
  env2.fc.dispute(o2.onchainId);
  env2.fc.refund(o2.onchainId, false);
  // No tx reported: the sync finds OrderRefunded(byArbiter = false) itself.
  await syncFromChain(env2.deps, T, o2.id, {});
  assert.equal(row(env2, o2.id).status, "NEUTRAL_REFUND");
});

test("the chain can be ahead of the database: one sync walks LOCKED → SETTLED and still reports to Stripe once", async () => {
  const env = await setup();
  const o = await lockedOrder(env);
  env.fc.accept(o.onchainId, HELPER);
  env.fc.markPaid(o.onchainId, HELPER, `0x${"12".repeat(32)}`);
  env.fc.complete(o.onchainId, HELPER, 1n);
  env.clock.t += 60_000;
  await streetCron(env.deps);
  assert.equal(row(env, o.id).status, "SETTLED");
  assert.equal(row(env, o.id).settled_by, "FINALIZE");
  assert.ok(row(env, o.id).settle_tx, "settlement tx found from the chain's events");
  assert.equal(env.fl.calls.length, 1);
});

test("vendor confirm: no wallet, one answer per helper, only while a helper is on it", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const token = (await getOrderView(env.deps, T, o.id)).body.order.vendorConfirm.token;
  const v = await vendorView(env.deps, token);
  assert.deepEqual(v.body, { ok: true, amountInrPaise: 45_000, answer: null, open: true });
  assert.ok(!JSON.stringify(v.body).includes(VPA));
  assert.equal((await vendorAnswer(env.deps, token, { received: "yes" })).status, 400);
  assert.equal((await vendorAnswer(env.deps, token, { received: true })).status, 200);
  assert.equal((await vendorAnswer(env.deps, token, { received: false })).status, 409, "one-time");
  assert.equal((await vendorView(env.deps, token)).body.answer, "RECEIVED");
  assert.equal((await vendorView(env.deps, "nope")).status, 404);
  assert.equal((await vendorView(env.deps, "0".repeat(48))).status, 404);
  // Helpers and strangers never get the vendor link; only the traveler does.
  assert.equal((await getOrderView(env.deps, H, o.id)).body.order.vendorConfirm, undefined);
  assert.equal((await getOrderView(env.deps, as(STRANGER), o.id)).status, 404);
});

// ───────── purge, drafts, gate mode ─────────

test("cron purge: secrets are hard-deleted at purge_at (30 days after the end), not a moment before", async () => {
  const env = await setup();
  const o = await paidOrder(env);
  const tx = env.fc.complete(o.onchainId, TRAVELER, 0n);
  await verifySettlement(env.deps, T, o.id, { txHash: tx.hash });
  const purgeAt = row(env, o.id).purge_at;
  env.clock.t = purgeAt - 1;
  assert.equal(await purgeExpiredSecrets(env.deps), 0);
  assert.ok(secrets(env, o.id));
  env.clock.t = purgeAt;
  const out = await streetCron(env.deps);
  assert.equal(out.purged, 1);
  assert.equal(secrets(env, o.id), undefined);
  assert.equal(row(env, o.id).pii_purged_at, purgeAt);
  assert.equal(events(env, o.id).at(-1), "PII_PURGED");
  // The order itself stays (hashes, amounts, tx hashes, Stripe record), with no shop details left to show.
  const view = (await getOrderView(env.deps, T, o.id)).body.order;
  assert.equal(view.status, "SETTLED");
  assert.equal(view.shop, null);
  assert.equal(view.piiPurged, true);
  assert.equal(view.ledger.paymentRecordId, "pr_test_1");
  // Live orders are never purged.
  const live = await lockedOrder(env);
  env.clock.t += 365 * 86_400_000;
  await purgeExpiredSecrets(env.deps);
  assert.ok(secrets(env, live.id));
});

test("drafts nobody locked expire, then lose their secrets after 24 hours", async () => {
  const env = await setup();
  const d = await draft(env);
  env.clock.t += 30 * 60_000;
  assert.equal(await expireDrafts(env.deps), 0);
  env.clock.t += 2 * 3_600_000;
  assert.equal(await expireDrafts(env.deps), 1);
  assert.equal(row(env, d.order.id).status, "EXPIRED");
  env.clock.t += 86_400_000;
  assert.equal(await purgeExpiredSecrets(env.deps), 1);
  assert.equal(secrets(env, d.order.id), undefined);
});

test("a redeployed contract: old orders are never synced against the new contract's ids, and can't change", async () => {
  const env = await setup();
  const old = await lockedOrder(env);
  env.fc.accept(old.onchainId, HELPER);
  await syncFromChain(env.deps, T, old.id, {});
  env.fc.address = "0xc0ffee0000000000000000000000000000000002"; // PULSE_CHECKOUT_ADDRESS now points elsewhere
  const reads = env.fc.calls.getOrder;
  env.sqlite.prepare("UPDATE street_orders SET synced_at = 0").run();
  await streetCron(env.deps);
  await getOrderView(env.deps, T, old.id);
  assert.equal(env.fc.calls.getOrder, reads, "no chain reads for the old contract's order");
  assert.equal((await revealUpi(env.deps, H, old.id)).status, 403);
  assert.equal((await submitUtr(env.deps, H, old.id, { utr: UTR })).status, 409);
  assert.equal((await syncFromChain(env.deps, T, old.id, {})).status, 409);
  assert.equal((await verifySettlement(env.deps, T, old.id, { txHash: old.lockTx.hash })).status, 409);
  assert.equal(row(env, old.id).status, "ACCEPTED");
  // A new order on the new contract can reuse on-chain id 1 without clashing.
  const fresh = await lockedOrder(env);
  assert.equal(row(env, fresh.id).checkout, "0xc0ffee0000000000000000000000000000000002");
  assert.deepEqual((await listOpenOrders(env.deps)).body.orders.map((o) => o.id), [fresh.id]);
});

test("the audit timeline is append-only", async () => {
  const env = await setup();
  const d = await draft(env);
  assert.throws(() => env.sqlite.prepare("UPDATE street_order_events SET kind = 'X' WHERE order_id = ?").run(d.order.id), /append-only/);
  assert.throws(() => env.sqlite.prepare("DELETE FROM street_order_events WHERE order_id = ?").run(d.order.id), /append-only/);
});

test("contract gate: without PulseCheckout, QR parsing and quotes work; lock/accept say it's needed", async () => {
  const env = await setup({ chain: false });
  const p = previewQuote({ qr: QR }, PRICES, 0, MAX);
  assert.equal(p.status, 200);
  assert.equal(p.body.shop.upiMasked, "ra•••••a@okaxis");
  assert.equal(p.body.quotes.USDT.amountWei, "5084745770000000000");
  assert.ok(p.body.quotes.NATIVE.amountWei);
  assert.equal(previewQuote({ upi: VPA, amountInr: "3000" }, PRICES, 0, MAX).status, 400);
  assert.equal(previewQuote({ upi: VPA }, PRICES, 0, MAX).body.quotes, null);
  const c = await createDraft(env.deps, T, { qr: QR, token: "USDT" }, PRICES, MAX);
  assert.equal(c.status, 409);
  assert.match(c.body.error, new RegExp(NEEDS_CONTRACT));
  assert.equal((await revealUpi(env.deps, H, "S0000000000000000")).status, 409);
  assert.deepEqual((await listOpenOrders(env.deps)).body, { ok: true, orders: [], needsContract: true });
  assert.deepEqual(await streetCron(env.deps), { purged: 0, expired: 0, synced: 0, ledger: 0 });
});

test("draft creation: wallet sign-in required, the QR's amount wins, coin and fee validated, drafts capped per hour", async () => {
  const env = await setup();
  assert.equal((await createDraft(env.deps, null, { qr: QR, token: "USDT" }, PRICES, MAX)).status, 401);
  assert.equal((await createDraft(env.deps, { sub: "github:1", wallet: null }, { qr: QR, token: "USDT" }, PRICES, MAX)).status, 401);
  assert.match((await createDraft(env.deps, T, { qr: QR, token: "USDT", amountInr: "500" }, PRICES, MAX)).body.error, /QR sets the amount to ₹450.00/);
  assert.equal((await createDraft(env.deps, T, { qr: QR, token: "DOGE" }, PRICES, MAX)).status, 400);
  assert.equal((await createDraft(env.deps, T, { qr: QR, token: "USDT", feeBps: 500 }, PRICES, MAX)).status, 400);
  assert.equal((await createDraft(env.deps, T, { upi: VPA, amountInr: "0", token: "USDT" }, PRICES, MAX)).status, 400);
  assert.equal((await createDraft(env.deps, T, { upi: VPA, amountInr: "2000.50", token: "USDT" }, PRICES, MAX)).status, 400);
  assert.equal((await createDraft(env.deps, T, { qr: QR, token: "USDT" }, null, MAX)).status, 503);
  const typed = await createDraft(env.deps, T, { upi: VPA, amountInr: "1,999", token: "BNB", feeBps: 200 }, PRICES, MAX);
  assert.equal(typed.status, 200);
  assert.equal(typed.body.lock.token, ZERO);
  assert.equal(typed.body.lock.value, typed.body.lock.totalWei, "BNB is sent as value");
  assert.equal(typed.body.order.shop.upiMasked, "ra•••••a@okaxis");
  for (let i = 1; i < 10; i++) await draft(env);
  assert.equal((await createDraft(env.deps, T, { qr: QR, token: "USDT" }, PRICES, MAX)).status, 429);
});
