import type { D1Database } from "./bindings.server";
import type { CheckoutSession, StripeEvent } from "./stripe-core";

/**
 * The pure part of Instant Pay by card: the dashboard's Instant Pay panel pays a wallet by card through Stripe Checkout.
 * Request validation, Checkout params and webhook event handling. No runtime imports, so `node --test` runs it directly
 * (tests/instant-card.test.mjs) and the browser can share the limits. Worker wiring lives in instant-card.server.ts.
 *
 * The rules match card payments on payment links (stripe-core.ts): the browser's return from Checkout proves nothing,
 * only a signed webhook (or Stripe's own API, asked with our secret key) moves a row to 'paid', and every update is
 * idempotent, so Stripe's retries and a replayed event change nothing.
 */

/** metadata.flow on every Instant Pay Checkout Session and its PaymentIntent. Nothing else in Pulse sets it. */
export const INSTANT_FLOW = "instant_pay";

export const INSTANT_FIATS = ["INR", "USD", "EUR"] as const;
export type InstantFiat = (typeof INSTANT_FIATS)[number];

/** Smallest card payment, in minor units: ₹50 (about $0.55, above Stripe's $0.50 minimum), $0.50, €0.50. */
export const INSTANT_MIN_MINOR: Record<InstantFiat, number> = { INR: 5000, USD: 50, EUR: 50 };
/** Stripe's largest amount for these currencies (8 digits of minor units). */
export const INSTANT_MAX_MINOR = 99_999_999;
/** Same limit as an on-chain memo, so one memo works on every rail. */
export const INSTANT_MEMO_MAX_BYTES = 64;

const ATTEMPT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type InstantCardInput = {
  /** What the payer typed in "Send to" (0x address or name.ai); the server resolves and checks it. */
  to: string;
  fiat: InstantFiat;
  /** Computed here from the decimal amount the payer typed: the browser never sends minor units. */
  amountMinor: number;
  memo: string;
  /** A UUID the browser makes once per payment attempt: the Stripe idempotency key, so a double click is one session. */
  attempt: string;
};

export function isInstantFiat(v: unknown): v is InstantFiat {
  return typeof v === "string" && (INSTANT_FIATS as readonly string[]).includes(v);
}

/** "50", "50.5", "1,250.25" → minor units; anything else (negative, 3 decimals, exponent, empty) → null. */
export function decimalToMinor(raw: unknown): number | null {
  const text = typeof raw === "number" && Number.isFinite(raw) ? String(raw) : typeof raw === "string" ? raw : null;
  if (text === null) return null;
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/,/g, ""));
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
}

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Validates the browser's request body. Every message is safe to show the payer. */
export function parseInstantCardInput(raw: Record<string, unknown>): { ok: true; value: InstantCardInput } | { ok: false; error: string } {
  const to = typeof raw.to === "string" ? raw.to.trim() : "";
  if (!to || to.length > 100) return { ok: false, error: "Enter the wallet address (0x…) to pay." };
  if (!isInstantFiat(raw.fiat)) return { ok: false, error: "Card payments are in ₹ INR, $ USD or € EUR." };
  const fiat = raw.fiat;
  const amountMinor = decimalToMinor(raw.amount);
  if (amountMinor === null || amountMinor <= 0) return { ok: false, error: "Enter an amount like 50 or 50.25." };
  if (amountMinor < INSTANT_MIN_MINOR[fiat]) return { ok: false, error: `The smallest card payment is ${minorText(INSTANT_MIN_MINOR[fiat], fiat)}.` };
  if (amountMinor > INSTANT_MAX_MINOR) return { ok: false, error: `The largest card payment is ${minorText(INSTANT_MAX_MINOR, fiat)}.` };
  // Control characters out, then the same 64-byte limit as an on-chain memo.
  const memo = (typeof raw.memo === "string" ? raw.memo : "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (utf8Length(memo) > INSTANT_MEMO_MAX_BYTES) return { ok: false, error: `Keep the memo to ${INSTANT_MEMO_MAX_BYTES} bytes.` };
  const attempt = typeof raw.attempt === "string" ? raw.attempt.trim() : "";
  if (!ATTEMPT_RE.test(attempt)) return { ok: false, error: "Reload the page and try again." };
  return { ok: true, value: { to, fiat, amountMinor, memo, attempt: attempt.toLowerCase() } };
}

const SYMBOL: Record<InstantFiat, string> = { INR: "₹", USD: "$", EUR: "€" };

/** 5000 + INR → "₹50", 5025 → "₹50.25" (plain, so it works the same in Node and in the Worker). */
export function minorText(minor: number, fiat: InstantFiat): string {
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  return `${SYMBOL[fiat]}${whole.toLocaleString("en-US")}${frac ? `.${String(frac).padStart(2, "0")}` : ""}`;
}

export function shortWallet(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export type InstantCheckout = {
  /** Checksummed wallet the payment is for. */
  recipient: string;
  /** "name.ai" when paid by name, else null. */
  recipientLabel: string | null;
  /** The payer's wallet when they signed in with one, else null. */
  payerWallet: string | null;
  fiat: InstantFiat;
  amountMinor: number;
  memo: string;
};

/** Where Checkout sends the payer back to: the dashboard's Instant Pay panel, which then asks the server for the status. */
export function instantReturnUrls(base: string): { success_url: string; cancel_url: string } {
  return {
    success_url: `${base}/dashboard?tab=pay&paid=card&session={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/dashboard?tab=pay&card=cancelled`,
  };
}

/**
 * Checkout Session params: one line item in the payer's chosen currency, the same export fields as payment links
 * (required billing address + description: Stripe India asks for both on international cards), Adaptive Pricing, and
 * metadata that marks the flow and names the wallet. Metadata never carries the payer's name, email or card.
 */
export function instantCheckoutParams(p: InstantCheckout, base: string): Record<string, unknown> {
  const what = p.memo || "Instant Pay";
  const to = p.recipientLabel ?? shortWallet(p.recipient);
  const metadata: Record<string, string> = { flow: INSTANT_FLOW, recipient_wallet: p.recipient };
  if (p.recipientLabel) metadata.recipient_name = p.recipientLabel;
  if (p.payerWallet) metadata.payer_wallet = p.payerWallet;
  if (p.memo) metadata.memo = p.memo;
  return {
    mode: "payment",
    line_items: [{ quantity: 1, price_data: { currency: p.fiat.toLowerCase(), unit_amount: p.amountMinor, product_data: { name: `${what} · to ${to}` } } }],
    billing_address_collection: "required",
    payment_intent_data: { description: `Export of services: ${what}`, metadata },
    adaptive_pricing: { enabled: true },
    metadata,
    ...instantReturnUrls(base),
  };
}

/** Records a just-created Checkout Session as pending. A replayed create (same idempotency key) changes nothing. */
export async function recordInstantPending(database: D1Database, sessionId: string, p: InstantCheckout, payerSub: string, now = Date.now()): Promise<void> {
  await database
    .prepare(
      "INSERT OR IGNORE INTO instant_card_payments (session_id, recipient, recipient_label, payer_sub, payer_wallet, amount_minor, currency, memo, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9, ?9)",
    )
    .bind(sessionId, p.recipient, p.recipientLabel, payerSub, p.payerWallet, p.amountMinor, p.fiat, p.memo, now)
    .run();
}

/**
 * Applies one verified webhook event (or the same answer read from Stripe's API). Returns false for anything that isn't
 * an Instant Pay Checkout Session, without touching the database, so payment links and Billing are never affected.
 * Idempotent: a row moves to 'paid' at most once and a late failure can't undo it.
 */
export async function handleInstantCardEvent(database: D1Database, event: StripeEvent, now = Date.now()): Promise<boolean> {
  const s: CheckoutSession | undefined = event.data?.object;
  if (!s || s.metadata?.flow !== INSTANT_FLOW || typeof s.id !== "string" || !s.id.startsWith("cs_")) return false;
  const paid = (event.type === "checkout.session.completed" && s.payment_status === "paid") || event.type === "checkout.session.async_payment_succeeded";
  const failed = event.type === "checkout.session.async_payment_failed" || event.type === "checkout.session.expired";
  if (!paid && !failed) return true;
  // The row is normally written when the session is created; if that write was lost, rebuild it from the session.
  const recipient = s.metadata?.recipient_wallet ?? "";
  if (/^0x[0-9a-fA-F]{40}$/.test(recipient)) {
    await database
      .prepare(
        "INSERT INTO instant_card_payments (session_id, recipient, recipient_label, payer_sub, payer_wallet, amount_minor, currency, memo, status, created_at, updated_at) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, 'pending', ?8, ?8) ON CONFLICT(session_id) DO NOTHING",
      )
      .bind(s.id, recipient, s.metadata?.recipient_name ?? null, s.metadata?.payer_wallet ?? null, s.amount_total ?? 0, (s.currency ?? "").toUpperCase(), s.metadata?.memo ?? "", now)
      .run();
  }
  await database
    .prepare(
      "UPDATE instant_card_payments SET status = ?2, payment_intent = ?3, payer_country = ?4, presentment_minor = ?5, presentment_currency = ?6, updated_at = ?7 WHERE session_id = ?1 AND status != 'paid'",
    )
    .bind(
      s.id,
      paid ? "paid" : "failed",
      s.payment_intent ?? null,
      s.customer_details?.address?.country ?? null,
      s.presentment_details?.presentment_amount ?? null,
      s.presentment_details?.presentment_currency?.toUpperCase() ?? null,
      now,
    )
    .run();
  return true;
}
