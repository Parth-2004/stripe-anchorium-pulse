import { Hono } from "hono";
import { db } from "@/lib/bindings.server";
import { bad, json, rateLimit, tooMany } from "@/lib/guard.server";
import { LINK_ID_RE } from "@/lib/shop-shared";
import { cardSessionStatus, createCardCheckout, handleStripeEvent, stripeEnabled, verifyStripeSignature } from "@/lib/stripe.server";
import { completeProCheckout, meterInvoicePaid, meterSettledPayment } from "@/lib/billing-seller.server";
import { handleInstantCardEvent } from "@/lib/instant-card.server";
import type { Env } from "../env";

/** Card payments on payment links through Stripe Checkout, and the Stripe webhook. Logic in lib/stripe.server.ts. */
export const stripe = new Hono<Env>();

type Row = { id: string; fiat: string; amount_minor: number; note: string; owner: string; owner_handle: string | null; status: string; expires_at: number | null };

stripe.post("/api/links/:id/card", async (c) => {
  if (!(await rateLimit(c.req.raw, "links-card", "write"))) return tooMany();
  if (!stripeEnabled()) return bad("Card payments aren't switched on here yet.", 409);
  const id = c.req.param("id");
  if (!LINK_ID_RE.test(id)) return bad("This payment link doesn't exist.", 404);
  const l = await db().prepare("SELECT * FROM pay_links WHERE id = ?1").bind(id).first<Row>();
  if (!l) return bad("This payment link doesn't exist.", 404);
  if (l.status !== "open" || (l.expires_at !== null && l.expires_at <= Date.now())) return bad("This link is closed.", 409);
  const site = (process.env["NEXT_PUBLIC_SITE_URL"] ?? "").trim() || new URL(c.req.url).origin;
  try {
    const url = await createCardCheckout(
      { id: l.id, fiat: l.fiat, amountMinor: l.amount_minor, note: l.note, payee: l.owner_handle ? `${l.owner_handle}.ai` : "Anchorium Pulse seller" },
      site.replace(/\/$/, ""),
    );
    return json({ ok: true, url });
  } catch (error) {
    console.error("[api/links-card]", (error as Error).message);
    return bad("Couldn't start the card payment. Please try again.", 502);
  }
});

/** Stripe → us. No CORS (Stripe sends no Origin); the signature is the only authentication. */
stripe.post("/api/stripe/webhook", async (c) => {
  const secret = (process.env["STRIPE_WEBHOOK_SECRET"] ?? "").trim();
  if (!secret) return bad("Webhook not configured", 503);
  const raw = await c.req.text();
  if (!(await verifyStripeSignature(raw, c.req.header("stripe-signature") ?? null, secret))) return bad("Bad signature", 400);
  try {
    const event = JSON.parse(raw);
    await handleStripeEvent(event);
    await handleInstantCardEvent(event); // Instant Pay by card; ignores every event without metadata.flow = instant_pay
    await billingEvent(event);
  } catch (error) {
    console.error("[api/stripe-webhook]", (error as Error).message);
    return bad("Retry later", 500); // Stripe retries non-2xx with backoff
  }
  return json({ received: true });
});

/** GET /api/links/:id/card-payments → paid card payments of a link (country and currency only, never names). */
stripe.get("/api/links/:id/card-payments", async (c) => {
  if (!(await rateLimit(c.req.raw, "links-card-list", "read"))) return tooMany();
  const id = c.req.param("id");
  if (!LINK_ID_RE.test(id)) return bad("This payment link doesn't exist.", 404);
  const r = await db()
    .prepare("SELECT session_id, amount_minor, currency, presentment_minor, presentment_currency, payer_country, status, updated_at FROM card_payments WHERE link_id = ?1 AND status = 'paid' ORDER BY updated_at DESC LIMIT 50")
    .bind(id)
    .all();
  return json({ ok: true, enabled: stripeEnabled(), payments: r.results });
});

/** GET /api/stripe/session/:id → pending / paid / failed for the payer's return page (no personal data). */
stripe.get("/api/stripe/session/:id", async (c) => {
  if (!(await rateLimit(c.req.raw, "stripe-session", "read"))) return tooMany();
  const id = c.req.param("id");
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return bad("Unknown card payment.", 404);
  const s = await cardSessionStatus(id);
  if (!s) return bad("Unknown card payment.", 404);
  return json({ ok: true, session: s });
});

/**
 * The Billing side of the same webhook (all handlers are idempotent, so Stripe's retries are safe):
 *   - a card payment of a payment link → one settled payment on the seller's Pulse Pro meter,
 *   - a Pulse Pro Checkout → link the subscription to the seller's account and grant launch credits,
 *   - a seller's client paid an invoice by card → meter it.
 */
type BillingEvt = { type: string; data: { object: Record<string, unknown> } };
async function billingEvent(event: BillingEvt): Promise<void> {
  const o = event.data?.object ?? {};
  const meta = (o.metadata ?? {}) as Record<string, string>;
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (meta.link_id && (o.payment_status === "paid" || event.type === "checkout.session.async_payment_succeeded")) await meterSettledPayment(meta.link_id, String(o.id));
    if (meta.pulse_owner) await completeProCheckout(o as never);
  } else if (event.type === "invoice.paid") {
    await meterInvoicePaid(o as never);
  }
}
