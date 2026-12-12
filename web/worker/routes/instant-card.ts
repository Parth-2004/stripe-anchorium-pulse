import { Hono } from "hono";
import { getAppConfig } from "@/lib/config.server";
import { bad, json, rateLimit, readJsonBody, tooMany } from "@/lib/guard.server";
import { recordCryptoPayment } from "@/lib/instant-crypto-record.server";
import { createInstantCardCheckout, instantCardMode, instantCardSession, myInstantCardPayments, type ApiResult } from "@/lib/instant-card.server";
import { creatorOf } from "@/lib/shop.server";
import { getSession } from "../auth";
import type { Env } from "../env";

/**
 * Instant Pay by card (Stripe Checkout) for the dashboard's Instant Pay panel. Logic in lib/instant-card.server.ts; the
 * webhook that marks payments paid is the shared one in routes/stripe.ts.
 */
export const instantCard = new Hono<Env>();

const send = (r: ApiResult) => json(r.body, r.status);
const NEED_SIGNIN = "Sign in first (Google, GitHub or a wallet).";

async function who(request: Request) {
  const s = await getSession(request);
  return s ? creatorOf(s) : null;
}

/**
 * Where Checkout returns the payer: the site they started from. A POST that reaches this handler with an Origin header
 * passed the /api CORS check (our host, NEXT_PUBLIC_SITE_URL or CORS_ORIGINS), so a preview deployment returns to itself.
 */
function returnBase(request: Request): string {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).origin;
    } catch {
      /* fall through */
    }
  }
  const site = (process.env["NEXT_PUBLIC_SITE_URL"] ?? "").trim().replace(/\/+$/, "");
  return site || new URL(request.url).origin;
}

/** GET /api/instant-pay/card → whether the Card tile is offered here. */
instantCard.get("/api/instant-pay/card", async (c) => {
  if (!(await rateLimit(c.req.raw, "instant-card-mode", "read"))) return tooMany();
  const mode = instantCardMode();
  return json({ ok: true, enabled: !!mode, mode });
});

instantCard.post("/api/instant-pay/checkout", async (c) => {
  if (!(await rateLimit(c.req.raw, "instant-card-checkout", "write"))) return tooMany();
  const payer = await who(c.req.raw);
  if (!payer) return bad(NEED_SIGNIN, 401);
  const body = await readJsonBody(c.req.raw);
  if (!body || typeof body !== "object") return bad("Send the payment details as JSON.", 400);
  try {
    return send(await createInstantCardCheckout(getAppConfig(), payer, body as Record<string, unknown>, returnBase(c.req.raw)));
  } catch (error) {
    console.error("[api/instant-pay-checkout]", (error as Error).message);
    return bad("Couldn't start the card payment. Please try again.", 500);
  }
});

instantCard.get("/api/instant-pay/session/:id", async (c) => {
  if (!(await rateLimit(c.req.raw, "instant-card-session", "read"))) return tooMany();
  const id = c.req.param("id");
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return bad("Unknown card payment.", 404);
  const viewer = await who(c.req.raw);
  if (!viewer) return bad(NEED_SIGNIN, 401);
  try {
    return send(await instantCardSession(id, viewer));
  } catch (error) {
    console.error("[api/instant-pay-session]", (error as Error).message);
    return bad("Couldn't read this card payment. It retries on its own.", 500);
  }
});

instantCard.get("/api/instant-pay/card-payments", async (c) => {
  if (!(await rateLimit(c.req.raw, "instant-card-list", "read"))) return tooMany();
  const viewer = await who(c.req.raw);
  if (!viewer) return bad(NEED_SIGNIN, 401);
  try {
    return send(await myInstantCardPayments(viewer));
  } catch (error) {
    console.error("[api/instant-pay-card-payments]", (error as Error).message);
    return bad("Couldn't load card payments.", 500);
  }
});

/**
 * POST /api/instant-pay/crypto-record {txHash} → logs a BNB/USDT Instant Pay in Stripe (Payment Records API) after
 * verifying it on BNB Smart Chain. Called by the dashboard right after a crypto Instant Pay; never blocks it.
 */
instantCard.post("/api/instant-pay/crypto-record", async (c) => {
  if (!(await rateLimit(c.req.raw, "instant-crypto-record", "write"))) return tooMany();
  const reporter = await who(c.req.raw);
  if (!reporter) return bad(NEED_SIGNIN, 401);
  const body = await readJsonBody(c.req.raw);
  if (!body || typeof body !== "object") return bad("Send {txHash} as JSON.", 400);
  try {
    return send(await recordCryptoPayment(getAppConfig(), reporter, body as Record<string, unknown>));
  } catch (error) {
    console.error("[api/instant-pay-crypto-record]", (error as Error).message);
    return bad("Couldn't log the payment in Stripe. It's still final on-chain.", 500);
  }
});
