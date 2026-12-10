#!/usr/bin/env node
/**
 * End-to-end check against a running deployment (wrangler dev or the live Worker) with a Stripe TEST key:
 * health → catalog → Billing Lab: start, run all 12 months on the test clock, settle → every invoice must match.
 *
 *   node scripts/stripe-e2e.mjs http://localhost:8787
 *   node scripts/stripe-e2e.mjs https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev
 */
const base = (process.argv[2] ?? "http://localhost:8787").replace(/\/$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json", origin: base } : { origin: base }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON: an edge error page or a cut-off body */
  }
  if (!res.ok || !json || json.ok === false) {
    const err = new Error(`${method} ${path} → ${res.status} ${json?.error ?? text.slice(0, 200).replace(/\s+/g, " ")}`);
    err.retryable = !json || res.status >= 500 || res.status === 429;
    throw err;
  }
  return json;
}
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const health = await call("GET", "/api/health");
log(`health ok (stripe ${health.stripe?.enabled ? health.stripe.mode : "off"})`);
const cat = await call("POST", "/api/billing/catalog", {});
log(`catalog: meter ${cat.catalog.meter.id}; created ${cat.created.length} objects`);
const lab = await call("POST", "/api/lab", {});
log(`lab ${lab.lab}: ${lab.objects.map((o) => o.id).join(", ")}`);

// Stripe advances a test clock in the background; a month with renewals can take several minutes.
async function ready() {
  const until = Date.now() + 20 * 60_000;
  let misses = 0;
  while (Date.now() < until) {
    try {
      const s = await call("GET", `/api/lab/${lab.lab}`);
      misses = 0;
      if (s.clock?.status === "ready") return s;
    } catch (e) {
      if (!e.retryable || ++misses > 5) throw e;
      log(`poll retry: ${e.message}`);
    }
    await sleep(5000);
  }
  throw new Error("clock never became ready (20 min)");
}
let s = await ready();
log(`month 1 preview: ${s.next ? `${s.next.total} ${s.next.currency}` : "none"}`);
async function step() {
  // A step waits for Stripe to count the month's meter events before it moves the clock; if they aren't counted yet it
  // answers `pending` and is simply sent again.
  for (let tries = 0; ; tries++) {
    const r = await call("POST", `/api/lab/${lab.lab}/step`, {});
    if (!r.pending) return r;
    if (tries >= 20) throw new Error(`month ${r.month + 1}: Stripe never counted the meter events`);
    log(`month ${r.month + 1}: waiting for Stripe to count ${r.reported} meter events…`);
    await sleep(5000);
  }
}
for (let i = 0; i < 14; i++) {
  const r = await step();
  log(`step: month ${r.month + 1}, metered ${r.reported}, settled ${r.settled.map((x) => x.rail).join("/") || "-"}${r.done ? " (done)" : ""}`);
  s = await ready();
  if (r.done) break;
}
const a = s.audit;
for (const row of [...a.pro, ...a.retainer]) console.log(`${row.ok ? "✓" : "✗"} ${row.label}: expected ${row.expected} got ${row.actual} ${row.currency} ${row.status ?? ""} ${row.note ?? ""}`);
log(`audit: ${a.checked} checked, ${a.mismatches} mismatches; credits left ${JSON.stringify(s.seller.credits)}`);
const unpaid = a.retainer.filter((r) => r.status !== "paid").length;
if (a.mismatches || a.checked < a.pro.length + a.retainer.length || unpaid) {
  console.error(`FAIL: ${a.mismatches} mismatches, ${a.checked}/${a.pro.length + a.retainer.length} invoices, ${unpaid} retainer invoices unpaid`);
  process.exit(1);
}
console.log(`PASS: lab ${base}/lab/?lab=${lab.lab}`);
