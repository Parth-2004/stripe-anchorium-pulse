import type { Fiat } from "./fiat";

/**
 * Payment links ("Request money") and Guest Checkout, shared by the API Worker and the browser.
 *
 * A payment link is a fixed amount a signed-in user with an activated profile asks for. Anyone can pay it:
 *   - with a wallet (payInstant, verified from the PaymentSent event),
 *   - by UPI if the owner added a UPI ID (confirmed by the payer, never counted on-chain),
 *   - with no wallet at all: a Guest Checkout order. A verified sponsor locks the amount in AgentPayHub escrow for the
 *     seller, the guest pays the sponsor directly by UPI, and the sponsor releases the escrow once the money is in.
 *     Anchorium Pulse never touches money.
 */

export const LINK_ID_RE = /^[a-z2-9]{10}$/;
export const ORDER_ID_RE = /^G[A-Z2-9]{7}$/;
export const LINK_NOTE_MAX = 80;
export const BUYER_NAME_MAX = 32;
export const MAX_OPEN_LINKS = 50;
/** Expiry choices for a new link, in hours (0 = no expiry). */
export const LINK_EXPIRY_HOURS = [0, 24, 72, 168, 720] as const;

/** An OPEN guest order nobody accepted within this window expires. */
export const ORDER_OPEN_MS = 30 * 60 * 1000;
/** A sponsor who accepted has this long to lock the escrow, else the order goes back to the desk. */
export const ACCEPT_WINDOW_MS = 15 * 60 * 1000;
/** Escrow deadline a sponsor locks for: after it, anyone can refund the sponsor (contract minimum is 1 hour). */
export const SPONSOR_ESCROW_HOURS = 24;
/** A locked escrow must hold at least this share of the order's value at today's price. */
export const MIN_ESCROW_VALUE_RATIO = 0.97;
/** Default per-order cap in ₹ (NEXT_PUBLIC_GUEST_ORDER_CAP_INR overrides it). */
export const DEFAULT_GUEST_CAP_INR = 2_000;

export const ORDER_MEMO_PREFIX = "ORDER:";

/**
 * The sponsor's escrow memo: "ORDER:<order id>:<commitment>", where the commitment is the first 16 hex characters of
 * SHA-256("anchorium-pulse/upi:<order id>:<upi id, lower case>"). Only the wallet that creates the escrow writes its
 * memo, so the commitment proves which UPI ID that sponsor wants the guest to pay, without a website sign-in (the
 * Agentic Wallet can't do one) and without putting the UPI ID itself on-chain. 31 bytes, under the 64-byte limit.
 */
export async function sponsorCommitment(orderId: string, vpa: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`anchorium-pulse/upi:${orderId}:${vpa.trim().toLowerCase()}`));
  return Array.from(new Uint8Array(d).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function orderMemo(orderId: string, vpa: string): Promise<string> {
  return `${ORDER_MEMO_PREFIX}${orderId}:${await sponsorCommitment(orderId, vpa)}`;
}

/** "ORDER:G4FHN4QP:1a2b…" → { orderId, commitment }, else null. */
export function parseOrderMemo(memo: string): { orderId: string; commitment: string } | null {
  const m = /^ORDER:(G[A-Z2-9]{7}):([0-9a-f]{16})$/.exec(memo);
  return m ? { orderId: m[1], commitment: m[2] } : null;
}
/** Memo for a wallet payment through a link: "L:<id> <note>", cut to the hub's 64-byte limit. */
export function linkMemo(linkId: string, note: string): string {
  let memo = `L:${linkId}${note ? ` ${note}` : ""}`;
  while (new TextEncoder().encode(memo).length > 64) memo = memo.slice(0, -1);
  return memo;
}

export function guestCapInr(): number {
  const raw = Number(process.env.NEXT_PUBLIC_GUEST_ORDER_CAP_INR);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_GUEST_CAP_INR;
}

export const ORDER_STATUSES = ["OPEN", "ACCEPTED", "ESCROW_LOCKED", "PAYMENT_REPORTED", "COMPLETED", "CANCELLED", "EXPIRED", "REFUNDED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const STATUS_META: Record<OrderStatus, { label: string; tone: "neutral" | "pulse" | "amber" | "rose" | "sky" }> = {
  OPEN: { label: "Waiting for a sponsor", tone: "sky" },
  ACCEPTED: { label: "A sponsor is locking the escrow", tone: "sky" },
  ESCROW_LOCKED: { label: "Escrow locked · pay the sponsor by UPI", tone: "pulse" },
  PAYMENT_REPORTED: { label: "UPI payment sent · sponsor is checking", tone: "amber" },
  COMPLETED: { label: "Paid · released to the seller on-chain", tone: "pulse" },
  CANCELLED: { label: "Cancelled", tone: "rose" },
  EXPIRED: { label: "Expired", tone: "neutral" },
  REFUNDED: { label: "Escrow refunded to the sponsor", tone: "rose" },
};

export function isClosed(s: OrderStatus): boolean {
  return s === "COMPLETED" || s === "CANCELLED" || s === "EXPIRED" || s === "REFUNDED";
}

/** Sponsor Desk terms. Bump the version when the text changes: sponsors accept again. */
export const SPONSOR_TERMS_VERSION = 2;
export const SPONSOR_TERMS: string[] = [
  "You front the seller from your own wallet: you lock the amount in AgentPayHub escrow. Anchorium Pulse never holds money and takes no fee.",
  "The guest pays you directly by UPI, to the UPI ID you give for this order. You check your bank and confirm, not Anchorium Pulse.",
  "Release the escrow only after the money is in your bank account and the UPI reference matches.",
  "If the guest doesn't pay, don't release. The seller can cancel the escrow to refund you, and after the deadline (24 hours) you can refund it yourself.",
  "Each order is capped (₹2,000 by default). Lock only what you can cover. If another sponsor locks the same order first, your escrow comes back to you after its deadline (or sooner if the seller cancels it).",
  "Payments you receive may be taxable for you. You are responsible for your own tax and for following the law where you live.",
];

export type LinkView = {
  id: string;
  owner: string;
  ownerHandle: string | null;
  fiat: Fiat;
  amountMinor: string;
  note: string;
  status: "open" | "closed";
  expiresAt: number | null;
  createdAt: number;
  paidCount: number;
  /** The owner's UPI ID, when they opted in (shown on the link page's UPI tab). */
  upi: { vpa: string; name: string } | null;
  /** Guest Checkout is available for this link (INR value within the cap, payments open). */
  guestCheckout: { amountInrPaise: string; capInr: number } | null;
  /** Card payments through Stripe Checkout are switched on for this deployment (any country, payer's own currency). */
  card: boolean;
  /** "test" while the deployment uses Stripe test keys: the page shows the 4242 test card. */
  cardMode: "test" | "live" | null;
  /** Set when the link pays a seller's Stripe invoice: the client can also pay it by card on Stripe's invoice page. */
  invoice?: { id: string; number: string | null; hostedUrl: string | null; status: string } | null;
};

/** A paid card payment of a link, as GET /api/links/:id/card-payments returns it. No names, only the country. */
export type CardPaymentView = {
  session_id: string;
  amount_minor: number;
  currency: string;
  presentment_minor: number | null;
  presentment_currency: string | null;
  payer_country: string | null;
  status: string;
  updated_at: number;
};

export type OrderAccess = "buyer" | "sponsor" | "seller" | "public";

export type OrderView = {
  id: string;
  access: OrderAccess;
  status: OrderStatus;
  linkId: string;
  seller: string;
  sellerHandle: string | null;
  fiat: Fiat;
  amountMinor: string;
  amountInrPaise: string;
  note: string;
  /** Buyer and sponsor only. */
  buyerName: string | null;
  sponsor: string | null;
  sponsorHandle: string | null;
  /** Buyer (after the escrow is locked) and sponsor only. */
  sponsorUpi: { vpa: string; name: string } | null;
  acceptedUntil: number | null;
  escrowId: string | null;
  escrowTx: string | null;
  escrowToken: string | null;
  escrowAmountWei: string | null;
  escrowDeadline: number | null;
  /** Buyer and sponsor only. */
  upiRef: string | null;
  /** Last 4 characters of the guest's UPI reference: enough for the sponsor to find the payment, shown to everyone. */
  upiRefLast4: string | null;
  releaseTx: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};
