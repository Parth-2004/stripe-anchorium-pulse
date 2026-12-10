import { Hono, type Context } from "hono";
import { ensureCatalog, getCatalog } from "@/lib/billing-catalog.server";
import { deleteLab, labState, labStep, startLab } from "@/lib/billing-lab.server";
import {
  acceptClientQuote,
  changePlan,
  clientInvoices,
  createClient,
  createClientInvoice,
  createClientQuote,
  createRetainer,
  linkForInvoice,
  listClients,
  planChangePreview,
  proCheckout,
  proPortal,
  proReturn,
  proStatus,
} from "@/lib/billing-seller.server";
import { getAppConfig } from "@/lib/config.server";
import { bad, json, rateLimit, readJsonBody, tooMany, type Tier } from "@/lib/guard.server";
import { creatorOf, type Creator } from "@/lib/shop.server";
import { db } from "@/lib/bindings.server";
import { StripeError, STRIPE_VERSION, stripe, stripeConfigured } from "@/lib/stripe-client.server";
import { getSession } from "../auth";
import type { Env } from "../env";

/**
 * Stripe Billing for Pulse: Pulse Pro for sellers, sellers' invoices / quotes / retainers to clients abroad, and the
 * public Billing Lab (test clocks). One step per request: the browser drives multi-step flows, which keeps each
 * request well under the Workers Free limit of 50 subrequests.
 */
export const billing = new Hono<Env>();

type C = Context<Env>;

function fail(error: unknown): Response {
  if (error instanceof StripeError) {
    console.error("[billing/stripe]", error.status, error.code, error.message, error.requestId);
    return json({ ok: false, error: error.message, code: error.code ?? null }, error.status === 404 ? 404 : error.status >= 500 ? 502 : 400);
  }
  console.error("[billing]", (error as Error).message);
  return json({ ok: false, error: (error as Error).message || "Something went wrong" }, 400);
}

function route(name: string, tier: Tier, fn: (c: C) => Promise<object>) {
  return async (c: C) => {
    if (!(await rateLimit(c.req.raw, name, tier))) return tooMany();
    if (!stripeConfigured()) return bad("Stripe isn't set up on this deployment.", 503);
    try {
      return json({ ok: true, ...(await fn(c)) });
    } catch (error) {
      return fail(error);
    }
  };
}

/** Routes that need a signed-in Pulse account (Google, GitHub or wallet). */
function authed(name: string, tier: Tier, fn: (c: C, who: Creator) => Promise<object>) {
  return route(name, tier, async (c) => {
    const s = await getSession(c.req.raw);
    if (!s) throw Object.assign(new Error("Sign in first (Google, GitHub or a wallet)."), { status: 401 });
    return fn(c, creatorOf(s));
  });
}

async function body(c: C): Promise<Record<string, unknown>> {
  const b = await readJsonBody(c.req.raw);
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
}

function id(c: C, name: string, prefix: string): string {
  const v = c.req.param(name) ?? "";
  if (!new RegExp(`^${prefix}_[A-Za-z0-9_]+$`).test(v)) throw new Error(`Bad ${name}`);
  return v;
}

function site(c: C): string {
  return ((process.env["NEXT_PUBLIC_SITE_URL"] ?? "").trim() || new URL(c.req.url).origin).replace(/\/$/, "");
}

const plan = (v: unknown) => (v === "scale" ? "scale" : "pro") as "pro" | "scale";

// ---------- catalog ----------

billing.get(
  "/api/billing/catalog",
  route("billing-catalog", "read", async () => {
    const cat = await getCatalog();
    return {
      stripeVersion: STRIPE_VERSION,
      catalog: cat ? { meter: cat.meter.id, prices: Object.fromEntries(Object.entries(cat.prices).map(([k, p]) => [k, p?.id ?? null])) } : null,
    };
  }),
);
billing.post("/api/billing/catalog", route("billing-setup", "strict", async () => ensureCatalog()));

// ---------- Billing Lab (public, test clocks) ----------

billing.post("/api/lab", route("lab-start", "strict", async () => startLab()));
billing.get("/api/lab/:clock", route("lab-read", "read", async (c) => labState(id(c, "clock", "clock"))));
billing.post("/api/lab/:clock/step", route("lab-step", "write", async (c) => labStep(id(c, "clock", "clock"))));
billing.delete("/api/lab/:clock", route("lab-delete", "write", async (c) => (await deleteLab(id(c, "clock", "clock")), {})));

// ---------- Pulse Pro (the seller's own plan) ----------

billing.get("/api/billing/me", authed("billing-me", "read", async (_c, who) => ({ pro: await proStatus(who.sub), ...(await listClients(who.sub)), wallet: who.wallet })));
billing.post("/api/billing/pro/checkout", authed("billing-pro", "write", async (c, who) => ({ url: await proCheckout(who, plan((await body(c)).plan), site(c)) })));
billing.get("/api/billing/pro/return/:session", authed("billing-pro", "read", async (c) => proReturn(c.req.param("session") ?? "")));
billing.get("/api/billing/pro/preview/:plan", authed("billing-pro", "read", async (c, who) => planChangePreview(who.sub, plan(c.req.param("plan")))));
billing.post("/api/billing/pro/plan", authed("billing-pro", "write", async (c, who) => changePlan(who.sub, plan((await body(c)).plan))));
billing.post("/api/billing/pro/portal", authed("billing-pro", "write", async (c, who) => ({ url: await proPortal(who.sub, `${site(c)}/billing/`) })));

// ---------- the seller's clients: invoices, quotes, retainers ----------

billing.post("/api/billing/clients", authed("billing-clients", "write", async (c, who) => createClient(who.sub, await body(c))));
billing.get("/api/billing/clients/:customer/invoices", authed("billing-clients", "read", async (c, who) => clientInvoices(who.sub, id(c, "customer", "cus"))));
billing.post("/api/billing/invoices", authed("billing-invoice", "write", async (c, who) => createClientInvoice(getAppConfig(), who, site(c), await body(c))));
billing.post(
  "/api/billing/invoices/:invoice/link",
  authed("billing-invoice", "write", async (c, who) => linkForInvoice(getAppConfig(), who, id(c, "invoice", "in"), (await body(c)).payTo)),
);
billing.post("/api/billing/quotes", authed("billing-quote", "write", async (c, who) => createClientQuote(who, await body(c))));
billing.post(
  "/api/billing/quotes/:quote/accept",
  authed("billing-quote", "write", async (c, who) => acceptClientQuote(getAppConfig(), who, site(c), id(c, "quote", "qt"), (await body(c)).payTo)),
);
billing.get("/api/billing/quotes/:quote/pdf", async (c) => {
  if (!(await rateLimit(c.req.raw, "billing-pdf", "read"))) return tooMany();
  try {
    const s = await getSession(c.req.raw);
    if (!s) return bad("Sign in first.", 401);
    const quote = id(c, "quote", "qt");
    const mine = await db().prepare("SELECT 1 AS x FROM seller_docs WHERE id = ?1 AND owner_sub = ?2").bind(quote, creatorOf(s).sub).first();
    if (!mine) return bad("That quote isn't yours.", 404);
    const res = await stripe.file(`/v1/quotes/${quote}/pdf`);
    return new Response(res.body, { headers: { "content-type": "application/pdf", "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
});
billing.post("/api/billing/retainers", authed("billing-retainer", "write", async (c, who) => createRetainer(who, await body(c))));
