import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { db } from "./bindings.server";
import { getPublicClient, resolveOptedIn } from "./chain.server";
import type { AppConfig } from "./config-types";
import {
  handleInstantCardEvent as applyEvent,
  instantCheckoutParams,
  parseInstantCardInput,
  recordInstantPending,
  shortWallet,
  INSTANT_FLOW,
  type InstantCheckout,
} from "./instant-card-core";
import type { Creator } from "./shop.server";
import { stripe, StripeError, stripeConfigured } from "./stripe-client.server";
import type { CheckoutSession, StripeEvent } from "./stripe-core";
import { stripeEnabled } from "./stripe.server";

/**
 * Instant Pay by card: the dashboard's Instant Pay panel pays a wallet by card on Stripe's hosted Checkout.
 *
 *   POST /api/instant-pay/checkout       validate → Checkout Session (idempotent per attempt) → pending row → Checkout URL
 *   Stripe webhook (worker/routes/stripe.ts) → handleInstantCardEvent → 'paid' / 'failed'
 *   GET  /api/instant-pay/session/:id     the payer's return page asks for the status
 *
 * The card money goes to this site's Stripe account and is recorded against the wallet; nothing moves on-chain.
 * Test mode only (stripe-client.server.ts refuses live keys). Pure logic and its tests: instant-card-core.ts.
 */

export type ApiResult = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): ApiResult => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string): ApiResult => ({ status, body: { ok: false, error } });

/** "test" when card payments can run here (test key + webhook secret), else null (the Card tile stays hidden). */
export function instantCardMode(): "test" | null {
  return stripeEnabled() && stripeConfigured() ? "test" : null;
}

/** EIP-7702 delegated accounts carry code but are still people's wallets (same rule as the direct-pay form). */
const isDelegatedEoa = (code: Hex | undefined) => !!code && code.toLowerCase().startsWith("0xef0100");

/**
 * The same checks as a direct wallet payment's "Send to" field, repeated here so a hand-made request can't skip them:
 * a wallet address or an opted-in .ai name; never the zero (burn) address, a contract, or the payer's own wallet.
 */
async function resolveRecipient(cfg: AppConfig, raw: string, payerWallet: Address | null): Promise<{ address: Address; label: string | null } | ApiResult> {
  const value = raw.trim().replace(/^@/, "");
  let address: Address;
  let label: string | null = null;
  if (isAddress(value)) {
    address = getAddress(value);
  } else {
    if (!/^[^\s/?#]{1,64}$/.test(value)) return fail(400, "Enter a 0x wallet address or a .ai name.");
    if (!cfg.hub) return fail(400, "Use their 0x wallet address.");
    const name = value.replace(/\.ai$/i, "");
    const profile = await resolveOptedIn(cfg, name);
    if (!profile) return fail(400, `${name}.ai hasn't turned on payments. Ask them for their wallet address.`);
    address = profile.address;
    label = `${profile.handle ?? name}.ai`;
  }
  if (address === zeroAddress) return fail(400, "That's the zero address, a burn address. It isn't anyone's wallet.");
  const blocked = [cfg.hub, ...Object.values(cfg.tokens)].filter(Boolean) as Address[];
  if (blocked.some((b) => b.toLowerCase() === address.toLowerCase())) return fail(400, "That's a contract address, not a wallet.");
  if (payerWallet && payerWallet.toLowerCase() === address.toLowerCase()) return fail(400, "That's your own wallet.");
  const code = await getPublicClient(cfg).getCode({ address });
  if (code && code !== "0x" && !isDelegatedEoa(code)) return fail(400, "That address is a smart contract, not a wallet, so it's blocked.");
  return { address, label };
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** POST /api/instant-pay/checkout {to, amount, fiat, memo, attempt} → {url, sessionId}. Needs a signed-in payer. */
export async function createInstantCardCheckout(cfg: AppConfig, payer: Creator, raw: Record<string, unknown>, returnBase: string): Promise<ApiResult> {
  if (!instantCardMode()) return fail(409, "Card payments aren't switched on here yet.");
  const parsed = parseInstantCardInput(raw);
  if (!parsed.ok) return fail(400, parsed.error);
  const input = parsed.value;
  let recipient: Awaited<ReturnType<typeof resolveRecipient>>;
  try {
    recipient = await resolveRecipient(cfg, input.to, payer.wallet);
  } catch (error) {
    console.error("[instant-card/recipient]", (error as Error).message);
    return fail(502, "Couldn't reach BNB Smart Chain to check this address. Try again.");
  }
  if ("status" in recipient) return recipient;
  const checkout: InstantCheckout = {
    recipient: recipient.address,
    recipientLabel: recipient.label,
    payerWallet: payer.wallet,
    fiat: input.fiat,
    amountMinor: input.amountMinor,
    memo: input.memo,
  };
  // One key per payment attempt (made by the browser), scoped to the payer without sending their account id to Stripe:
  // a double click or a retried request returns the same session instead of a second one.
  const idempotencyKey = `instant-pay-${input.attempt}-${(await sha256Hex(payer.sub)).slice(0, 16)}`;
  let session: CheckoutSession;
  try {
    session = await stripe.post<CheckoutSession>("/v1/checkout/sessions", instantCheckoutParams(checkout, returnBase), idempotencyKey);
  } catch (error) {
    const e = error as StripeError;
    console.error("[instant-card/checkout]", e.message, e.code ?? "", e.requestId ?? "");
    // Stripe's own 400s (an amount it won't take, a reused attempt with other details) are clear enough to show.
    // An attempt key reused with other details comes back as an idempotency_error (type, not code): say it plainly,
    // never echo Stripe's message (it quotes the key).
    if (e instanceof StripeError && e.status === 400) return fail(400, /idempoten/i.test(e.message) ? "Something changed mid-payment. Please press Pay again." : e.message);
    return fail(502, "Couldn't start the card payment. Please try again.");
  }
  if (!session.url) return fail(502, "Stripe returned no Checkout page. Please try again.");
  await recordInstantPending(db(), session.id, checkout, payer.sub);
  return ok({ url: session.url, sessionId: session.id });
}

/** Called by the Stripe webhook for every verified event; ignores everything that isn't an Instant Pay session. */
export function handleInstantCardEvent(event: StripeEvent): Promise<boolean> {
  return applyEvent(db(), event);
}

type Row = {
  session_id: string;
  recipient: string;
  recipient_label: string | null;
  payer_sub: string | null;
  amount_minor: number;
  currency: string;
  memo: string;
  status: string;
  payer_country: string | null;
  updated_at: number;
};

function canSee(row: Row, who: Creator): boolean {
  return row.payer_sub === who.sub || (!!who.wallet && row.recipient.toLowerCase() === who.wallet.toLowerCase());
}

/**
 * GET /api/instant-pay/session/:id → the status for the payer's return page (the payer or the recipient wallet only).
 * Normally the webhook has already marked it. While it is still pending, Stripe's API is asked directly with our
 * secret key (server to server, as trustworthy as the webhook; the browser's return proves nothing) and the same
 * idempotent update is applied. An unpaid session therefore stays pending, whoever opens the return URL.
 */
export async function instantCardSession(sessionId: string, who: Creator): Promise<ApiResult> {
  const read = () =>
    db()
      .prepare("SELECT session_id, recipient, recipient_label, payer_sub, amount_minor, currency, memo, status, payer_country, updated_at FROM instant_card_payments WHERE session_id = ?1")
      .bind(sessionId)
      .first<Row>();
  let row = await read();
  if (!row || !canSee(row, who)) return fail(404, "Unknown card payment.");
  if (row.status === "pending" && instantCardMode()) {
    try {
      const s = await stripe.get<CheckoutSession & { status?: string | null }>(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
      const type = s.payment_status === "paid" ? "checkout.session.completed" : s.status === "expired" ? "checkout.session.expired" : null;
      if (type && s.metadata?.flow === INSTANT_FLOW) {
        await applyEvent(db(), { id: `reconcile_${sessionId}`, type, data: { object: s } });
        row = (await read()) ?? row;
      }
    } catch (error) {
      console.error("[instant-card/reconcile]", (error as Error).message);
    }
  }
  return ok({
    session: {
      status: row.status,
      amountMinor: row.amount_minor,
      currency: row.currency,
      recipient: row.recipient,
      recipientLabel: row.recipient_label ?? shortWallet(row.recipient),
      memo: row.memo,
      payerCountry: row.payer_country,
    },
  });
}

/** GET /api/instant-pay/card-payments → paid Instant Pay card payments you sent, or received on your signed-in wallet. */
export async function myInstantCardPayments(who: Creator): Promise<ApiResult> {
  const r = await db()
    .prepare(
      "SELECT session_id, recipient, recipient_label, payer_sub, amount_minor, currency, memo, presentment_minor, presentment_currency, payer_country, updated_at FROM instant_card_payments WHERE status = 'paid' AND (payer_sub = ?1 OR recipient = ?2) ORDER BY updated_at DESC LIMIT 100",
    )
    .bind(who.sub, who.wallet ?? "")
    .all<Row & { presentment_minor: number | null; presentment_currency: string | null }>();
  return ok({
    payments: r.results.map(({ payer_sub, ...p }) => ({
      ...p,
      flow: INSTANT_FLOW,
      direction: payer_sub === who.sub ? "sent" : "received",
    })),
  });
}
