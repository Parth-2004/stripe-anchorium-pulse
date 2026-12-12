import { Hono } from "hono";
import { getAppConfig } from "@/lib/config.server";
import { bad, json, rateLimit, readJsonBody, tooMany, type Tier } from "@/lib/guard.server";
import { creatorOf } from "@/lib/shop.server";
import {
  claimable,
  createDraft,
  evidence,
  getOrderView,
  helperMe,
  listDisputes,
  listOpenOrders,
  myStreetOrders,
  previewQuote,
  requote,
  revealUpi,
  submitUtr,
  syncFromChain,
  vendorAnswer,
  vendorView,
  verifyLock,
  verifySettlement,
  DEFAULT_MAX_ORDER_USD_E8,
  STREET_FEE_BPS,
  STREET_MAX_INR_PAISE,
  STREET_MIN_FEE_PAISE,
  STREET_MIN_INR_PAISE,
  QUOTE_TTL_SEC,
  type Actor,
  type ApiResult,
  type StreetDeps,
} from "@/lib/street-checkout-core";
import { streetDeps, streetMaxOrderUsdE8, streetPrices, streetSetup } from "@/lib/street-checkout.server";
import { stripeConfigured } from "@/lib/stripe-client.server";
import { getSession } from "../auth";
import type { Env } from "../env";

/**
 * Lane 1: Crypto-to-UPI Street Checkout API (logic in lib/street-checkout-core.ts, chain + Stripe wiring in
 * lib/street-checkout.server.ts). Wallet actions need a SIWE wallet session; the vendor-confirm link needs nothing.
 */
export const streetCheckout = new Hono<Env>();

const P = "/api/street-checkout";
const send = (r: ApiResult) => json(r.body, r.status);
const ORDER_ID = /^S[0-9A-F]{16}$/;

async function actorOf(request: Request): Promise<Actor> {
  const s = await getSession(request);
  return s ? creatorOf(s) : null;
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  const b = await readJsonBody(request);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
}

/** Rate limit, then run; any unexpected error is logged (no secrets in it) and answered with a short message. */
async function guarded(request: Request, name: string, tier: Tier, fn: () => Promise<Response>): Promise<Response> {
  if (!(await rateLimit(request, `street-${name}`, tier))) return tooMany();
  try {
    return await fn();
  } catch (error) {
    console.error(`[api/street-checkout/${name}]`, (error as Error).message);
    return bad("Something went wrong on our side (or BNB Smart Chain didn't answer). Please try again.", 502);
  }
}

async function deps(): Promise<StreetDeps> {
  return streetDeps(getAppConfig());
}

/** GET /config: whether the on-chain part is live, plus the limits the UI enforces too. */
streetCheckout.get(`${P}/config`, (c) =>
  guarded(c.req.raw, "config", "read", async () => {
    const cfg = getAppConfig();
    const setup = await streetSetup(cfg);
    const live = !!setup.address && setup.deployed !== false;
    return json({
      ok: true,
      contract: live ? setup.address : null,
      configured: !!setup.address,
      deployed: setup.deployed,
      needsContract: !live,
      chainId: cfg.chainId,
      usdt: cfg.usdt,
      explorerTxBase: cfg.explorerTxBase,
      explorerAddressBase: cfg.explorerAddressBase,
      limits: {
        minInrPaise: STREET_MIN_INR_PAISE,
        maxInrPaise: STREET_MAX_INR_PAISE,
        minFeePaise: STREET_MIN_FEE_PAISE,
        feeBps: STREET_FEE_BPS,
        quoteTtlSec: QUOTE_TTL_SEC,
      },
      stripeLedger: stripeConfigured(),
    });
  }),
);

/** POST /parse-qr {qr | upi, amountInr?, feeBps?} → the parsed shop (masked) and live quotes in USDT and BNB. */
streetCheckout.post(`${P}/parse-qr`, (c) =>
  guarded(c.req.raw, "parse-qr", "write", async () => {
    const b = await body(c.req.raw);
    if (!b) return bad("Send {qr} as JSON.");
    const cfg = getAppConfig();
    const d = await deps();
    const [prices, max] = await Promise.all([streetPrices(cfg), streetMaxOrderUsdE8(d)]);
    return send(previewQuote(b, prices, Math.floor(Date.now() / 1000), d.chain ? max : DEFAULT_MAX_ORDER_USD_E8));
  }),
);

streetCheckout.post(`${P}/orders`, (c) =>
  guarded(c.req.raw, "create", "write", async () => {
    const b = await body(c.req.raw);
    if (!b) return bad("Send the order as JSON.");
    const cfg = getAppConfig();
    const d = await deps();
    const [prices, max] = await Promise.all([streetPrices(cfg), streetMaxOrderUsdE8(d)]);
    return send(await createDraft(d, await actorOf(c.req.raw), b, prices, max));
  }),
);

function idOr404(id: string): Response | null {
  return ORDER_ID.test(id) ? null : bad("Order not found.", 404);
}

streetCheckout.get(`${P}/orders/:id`, (c) =>
  guarded(c.req.raw, "order", "read", async () => idOr404(c.req.param("id")) ?? send(await getOrderView(await deps(), await actorOf(c.req.raw), c.req.param("id")))),
);

streetCheckout.post(`${P}/orders/:id/quote`, (c) =>
  guarded(c.req.raw, "requote", "write", async () => {
    const miss = idOr404(c.req.param("id"));
    if (miss) return miss;
    const cfg = getAppConfig();
    const d = await deps();
    const [prices, max] = await Promise.all([streetPrices(cfg), streetMaxOrderUsdE8(d)]);
    return send(await requote(d, await actorOf(c.req.raw), c.req.param("id"), (await body(c.req.raw)) ?? {}, prices, max));
  }),
);

/** POST routes that take {txHash | utr …} for one order. */
const orderPosts: [string, string, Tier, (d: StreetDeps, a: Actor, id: string, b: Record<string, unknown>) => Promise<ApiResult>][] = [
  ["verify-lock", "verify-lock", "write", verifyLock],
  ["reveal-upi", "reveal", "write", (d, a, id) => revealUpi(d, a, id)],
  ["submit-utr", "utr", "write", submitUtr],
  ["verify-settlement", "settle", "write", verifySettlement],
  ["sync", "sync", "write", syncFromChain],
];
for (const [path, name, tier, fn] of orderPosts) {
  streetCheckout.post(`${P}/orders/:id/${path}`, (c) =>
    guarded(c.req.raw, name, tier, async () => {
      const miss = idOr404(c.req.param("id"));
      if (miss) return miss;
      return send(await fn(await deps(), await actorOf(c.req.raw), c.req.param("id"), (await body(c.req.raw)) ?? {}));
    }),
  );
}

streetCheckout.get(`${P}/orders/:id/evidence`, (c) =>
  guarded(c.req.raw, "evidence", "read", async () => idOr404(c.req.param("id")) ?? send(await evidence(await deps(), await actorOf(c.req.raw), c.req.param("id")))),
);

streetCheckout.get(`${P}/helper/open-orders`, (c) => guarded(c.req.raw, "open", "read", async () => send(await listOpenOrders(await deps()))));
streetCheckout.get(`${P}/helper/me`, (c) => guarded(c.req.raw, "helper-me", "read", async () => send(await helperMe(await deps(), await actorOf(c.req.raw)))));
streetCheckout.get(`${P}/arbiter/disputes`, (c) => guarded(c.req.raw, "disputes", "read", async () => send(await listDisputes(await deps(), await actorOf(c.req.raw)))));
streetCheckout.get(`${P}/mine`, (c) => guarded(c.req.raw, "mine", "read", async () => send(await myStreetOrders(await deps(), await actorOf(c.req.raw)))));
streetCheckout.get(`${P}/claimable`, (c) => guarded(c.req.raw, "claimable", "read", async () => send(await claimable(await deps(), c.req.query("address") ?? ""))));

/** The shop's no-wallet confirmation link. Strict limits: the token is the only key. */
streetCheckout.get(`${P}/vendor-confirm/:token`, (c) => guarded(c.req.raw, "vendor-view", "read", async () => send(await vendorView(await deps(), c.req.param("token")))));
streetCheckout.post(`${P}/vendor-confirm/:token`, (c) =>
  guarded(c.req.raw, "vendor-answer", "strict", async () => send(await vendorAnswer(await deps(), c.req.param("token"), (await body(c.req.raw)) ?? {}))),
);
