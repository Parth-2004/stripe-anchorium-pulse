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
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(`${method} ${path} → ${res.status} ${json.error ?? ""}`);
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

async function ready() {
  for (let i = 0; i < 120; i++) {
    const s = await call("GET", `/api/lab/${lab.lab}`);
    if (s.clock.status === "ready") return s;
    await sleep(2500);
  }
  throw new Error("clock never became ready");
}
let s = await ready();
log(`month 1 preview: ${s.next ? `${s.next.total} ${s.next.currency}` : "none"}`);
for (let i = 0; i < 14; i++) {
  const r = await call("POST", `/api/lab/${lab.lab}/step`, {});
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
