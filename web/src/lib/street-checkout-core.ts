/**
 * Lane 1: Crypto-to-UPI Street Checkout. A traveler locks BNB or USDT in PulseCheckout for a shop that only takes UPI;
 * a bonded Agent ID helper pays the shop from their own UPI app and gets the crypto when the traveler confirms (or after
 * the 60-minute window). Stripe only sees the settled order, as an off-Stripe Payment Record. Never card ↔ crypto.
 *
 * Everything here is pure or takes its dependencies (D1, chain reader, Stripe ledger, clock) as arguments, so the unit
 * tests run it on node:sqlite with a fake chain and a fake Stripe (tests/street-checkout.test.mjs). Only bare-package
 * runtime imports (viem) for that reason; the real chain + Stripe wiring is in street-checkout.server.ts.
 *
 * Privacy: the UPI ID, shop name, salt, UTR and vendor-confirm token are AES-GCM sealed in street_order_secrets and
 * hard-deleted 30 days after the order ends. On-chain there are only salted hashes:
 *   vendorCommit = keccak256(abi.encode(bytes32 salt, string upiIdLowercase))   (PulseCheckout's documented format)
 *   utrHash      = keccak256(abi.encode(uint256 onchainId, string utr, bytes32 salt))   (salted: a bare 12-digit UTR
 *                  hash could be brute-forced in 10^12 tries, so the contract's unsalted example isn't used)
 */
import { encodeAbiParameters, keccak256, type Hex } from "viem";
import type { D1Database } from "./bindings.server";

// ───────────────────────────── limits ─────────────────────────────

export const STREET_FLOW = "lane1_crypto_to_upi";
/** ₹2,000 hard cap per order (PulseCheckout's own cap is $25). */
export const STREET_MAX_INR_PAISE = 200_000;
/** ₹10: with the ₹5 minimum fee, anything smaller breaks the contract's "fee ≤ 50% of amount" rule (InvalidFee). */
export const STREET_MIN_INR_PAISE = 1_000;
export const STREET_MIN_FEE_PAISE = 500;
export const STREET_FEE_BPS = { min: 100, max: 200, default: 150 } as const;
export const QUOTE_TTL_SEC = 120;
/** A lock mined up to 5 minutes after the quote expired still counts (wallet confirmation + block time). */
export const LOCK_GRACE_SEC = 300;
/** acceptBy passed to createOrder: helpers have 45 minutes to pick the order up (contract allows 5 min – 2 h). */
export const ACCEPT_WINDOW_SEC = 45 * 60;
export const DEFAULT_MAX_ORDER_USD_E8 = 25n * 10n ** 8n;
export const PURGE_AFTER_MS = 30 * 86_400_000;
export const DRAFT_PURGE_AFTER_MS = 86_400_000;
/** A draft nobody locked becomes EXPIRED an hour after its quote expired. */
export const DRAFT_EXPIRE_AFTER_SEC = 3_600;
export const MAX_OPEN_DRAFTS_PER_HOUR = 10;
export const UTR_RE = /^\d{12}$/;
/** Same rule as VPA_RE in upi.ts (a unit test keeps them equal). */
export const STREET_VPA_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
export const STRIPE_PM_DISPLAY_NAME = "Anchorium Pulse Crypto-to-UPI (BSC)";
export const LEDGER_MAX_ATTEMPTS = 20;
export const NEEDS_CONTRACT = "Needs the PulseCheckout contract";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = `0x${"0".repeat(64)}`;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const okP = <T>(value: T): Parsed<T> => ({ ok: true, value });
const failP = <T>(error: string): Parsed<T> => ({ ok: false, error });

export type ApiResult = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): ApiResult => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): ApiResult => ({ status, body: { ok: false, error, ...extra } });

// ───────────────────────────── UPI QR / UPI ID ─────────────────────────────

export type UpiTarget = { vpa: string; name: string | null; amountPaise: number | null; source: "qr" | "upi_id" };

export function normaliseVpa(raw: string): string {
  return raw.trim().toLowerCase();
}

/** "ravi.tea@okaxis" → "ra•••a@okaxis". */
export function maskVpa(vpa: string): string {
  const [h, psp] = normaliseVpa(vpa).split("@");
  if (!h || !psp) return "";
  return h.length <= 3 ? `${h[0]}••@${psp}` : `${h.slice(0, 2)}${"•".repeat(Math.min(6, h.length - 3))}${h.slice(-1)}@${psp}`;
}

/** Shop name from a QR: printable text only, at most 60 characters. */
export function cleanMerchantName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex
  const v = raw.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return v || null;
}

/** Optional "city / area" the traveler shows helpers (never the shop): letters, digits, spaces and , . ' - only. */
export function cleanArea(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.replace(/[^\p{L}\p{N} ,.'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  return v || null;
}

/** "250" / "250.5" / "1,250.00" → paise. Anything else (negatives, 3 decimals, exponents, junk) → null. */
export function inrToPaise(raw: unknown): number | null {
  const s = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw : null;
  if (s === null) return null;
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s.trim().replace(/,/g, ""));
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/** Null if the amount is allowed, else why not. */
export function checkStreetAmount(paise: number | null): string | null {
  if (paise === null) return "Enter the amount in rupees, like 250 or 250.50.";
  if (paise <= 0) return "The amount must be more than ₹0.";
  if (paise > STREET_MAX_INR_PAISE) return "Street Checkout is capped at ₹2,000 per order.";
  if (paise < STREET_MIN_INR_PAISE) return "The smallest order is ₹10 (the helper's ₹5 minimum fee can't be more than half the amount).";
  return null;
}

/**
 * A scanned UPI QR (`upi://pay?pa=…&pn=…&am=…&cu=INR`, as printed by Paytm, PhonePe, Google Pay and BHIM) or a typed UPI
 * ID (`handle@bank`). Keys are matched case-insensitively; `am` is optional (a static shop QR has none).
 */
export function parseUpiInput(raw: unknown): Parsed<UpiTarget> {
  if (typeof raw !== "string" || !raw.trim()) return failP("Scan the shop's UPI QR or type its UPI ID (like shop@okaxis).");
  const text = raw.trim();
  if (text.length > 2048) return failP("That's too long to be a UPI payment QR.");
  const m = /^upi:\/\/pay\?([\s\S]*)$/i.exec(text);
  if (!m) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return failP("That isn't a UPI payment QR (it should start with upi://pay).");
    const vpa = normaliseVpa(text);
    if (!STREET_VPA_RE.test(vpa)) return failP("That isn't a UPI ID. It looks like name@bank.");
    return okP({ vpa, name: null, amountPaise: null, source: "upi_id" });
  }
  const params = new URLSearchParams(m[1]);
  const get = (k: string): string | null => {
    for (const [key, v] of params) if (key.toLowerCase() === k) return v;
    return null;
  };
  const pa = get("pa");
  if (!pa || !pa.trim()) return failP("This UPI QR has no UPI ID in it (pa).");
  const vpa = normaliseVpa(pa);
  if (!STREET_VPA_RE.test(vpa)) return failP("The UPI ID in this QR isn't valid.");
  const cu = get("cu");
  if (cu && cu.trim().toUpperCase() !== "INR") return failP(`This QR asks for ${cu.trim().slice(0, 8)}, not rupees.`);
  const am = get("am");
  let amountPaise: number | null = null;
  if (am !== null && am.trim() !== "") {
    amountPaise = inrToPaise(am);
    const err = checkStreetAmount(amountPaise);
    if (err) return failP(amountPaise === null ? "The amount in this QR isn't valid." : err);
  }
  return okP({ vpa, name: cleanMerchantName(get("pn")), amountPaise, source: "qr" });
}

/** The standard UPI deep link for the helper's app. */
export function upiPayLink(vpa: string, name: string | null, paise: number, note: string): string {
  const parts: [string, string][] = [["pa", normaliseVpa(vpa)]];
  if (name) parts.push(["pn", name]);
  parts.push(["am", (paise / 100).toFixed(2)], ["cu", "INR"], ["tn", note.slice(0, 50)]);
  return `upi://pay?${parts.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

// ───────────────────────────── fee + quote ─────────────────────────────

export type StreetToken = "NATIVE" | "USDT";
export const COIN_OF: Record<StreetToken, "BNB" | "USDT"> = { NATIVE: "BNB", USDT: "USDT" };

export function parseToken(raw: unknown): StreetToken | null {
  if (raw === "USDT") return "USDT";
  if (raw === "BNB" || raw === "NATIVE") return "NATIVE";
  return null;
}

/** Fee in basis points: 100–200 (1–2 %), default 150. Null if outside the allowed range. */
export function parseFeeBps(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return STREET_FEE_BPS.default;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,4}$/.test(raw.trim()) ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= STREET_FEE_BPS.min && n <= STREET_FEE_BPS.max ? n : null;
}

/** max(₹5, round(amount × feeBps / 10 000)). */
export function helperFeePaise(amountPaise: number, feeBps: number): number {
  return Math.max(STREET_MIN_FEE_PAISE, Math.round((amountPaise * feeBps) / 10_000));
}

export type Prices = { inrPerUsdE8: bigint; bnbUsdE8: bigint | null; fxSource: string; bnbSource: string | null };

export type StreetQuote = {
  token: StreetToken;
  coin: "BNB" | "USDT";
  amountPaise: number;
  feePaise: number;
  feeBps: number;
  amountWei: string;
  feeWei: string;
  totalWei: string;
  usdE8: string;
  feeUsdE8: string;
  inrPerUsdE8: string;
  bnbUsdE8: string | null;
  source: string;
  /** What a foreign card typically costs on the same amount (3–8 %), for the comparison line. */
  cardFeePaise: { low: number; high: number };
  expiresAt: number;
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Paise → USD with 8 decimals, rounded up (the helper is never short). */
export function paiseToUsdE8(paise: number, inrPerUsdE8: bigint): bigint {
  return ceilDiv(BigInt(paise) * 10n ** 14n, inrPerUsdE8);
}

/** USD (8 decimals) → coin units (18 decimals), rounded up. USDT counts as $1, like the contract. */
export function usdE8ToWei(usdE8: bigint, token: StreetToken, bnbUsdE8: bigint | null): bigint {
  if (token === "USDT") return usdE8 * 10n ** 10n;
  if (!bnbUsdE8 || bnbUsdE8 <= 0n) throw new Error("BNB price missing");
  return ceilDiv(usdE8 * 10n ** 18n, bnbUsdE8);
}

export function computeQuote(input: { amountPaise: number; feeBps: number; token: StreetToken }, prices: Prices, nowSec: number, maxOrderUsdE8: bigint): Parsed<StreetQuote> {
  const err = checkStreetAmount(input.amountPaise);
  if (err) return failP(err);
  if (prices.inrPerUsdE8 <= 0n) return failP("Today's rupee rate is unavailable. Try again in a moment.");
  if (input.token === "NATIVE" && (!prices.bnbUsdE8 || prices.bnbUsdE8 <= 0n)) return failP("The live BNB price is unavailable right now. Pay in USDT, or try again shortly.");
  const feePaise = helperFeePaise(input.amountPaise, input.feeBps);
  const usdE8 = paiseToUsdE8(input.amountPaise, prices.inrPerUsdE8);
  const feeUsdE8 = paiseToUsdE8(feePaise, prices.inrPerUsdE8);
  // The contract re-prices BNB with its own Chainlink read when the order is created: keep 1 % headroom under its cap.
  const capped = input.token === "NATIVE" ? (usdE8 * 101n) / 100n : usdE8;
  if (capped > maxOrderUsdE8) {
    return failP(`That's about $${(Number(usdE8) / 1e8).toFixed(2)}, over the contract's $${(Number(maxOrderUsdE8) / 1e8).toFixed(0)} cap per order. Try a smaller amount.`);
  }
  const amountWei = usdE8ToWei(usdE8, input.token, prices.bnbUsdE8);
  let feeWei = usdE8ToWei(feeUsdE8, input.token, prices.bnbUsdE8);
  // PulseCheckout: fee × 10 000 ≤ amount × 5 000. At exactly ₹10 + ₹5 rounding can be 1 wei over, so clamp.
  if (feeWei * 2n > amountWei) feeWei = amountWei / 2n;
  return okP({
    token: input.token,
    coin: COIN_OF[input.token],
    amountPaise: input.amountPaise,
    feePaise,
    feeBps: input.feeBps,
    amountWei: amountWei.toString(),
    feeWei: feeWei.toString(),
    totalWei: (amountWei + feeWei).toString(),
    usdE8: usdE8.toString(),
    feeUsdE8: feeUsdE8.toString(),
    inrPerUsdE8: prices.inrPerUsdE8.toString(),
    bnbUsdE8: input.token === "NATIVE" && prices.bnbUsdE8 ? prices.bnbUsdE8.toString() : null,
    source: input.token === "NATIVE" ? `${prices.fxSource} · ${prices.bnbSource ?? "Chainlink BNB/USD"}` : `${prices.fxSource} · USDT = $1`,
    cardFeePaise: { low: Math.round(input.amountPaise * 0.03), high: Math.round(input.amountPaise * 0.08) },
    expiresAt: nowSec + QUOTE_TTL_SEC,
  });
}

// ───────────────────────────── hashes + sealed secrets ─────────────────────────────

const enc = new TextEncoder();

export function randomHex(bytes: number): Hex {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;
}

export const newSalt = (): Hex => randomHex(32);

export function vendorCommitOf(salt: Hex, vpa: string): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "string" }], [salt, normaliseVpa(vpa)]));
}

export function utrHashOf(onchainId: bigint, utr: string, salt: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "string" }, { type: "bytes32" }], [onchainId, utr, salt]));
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** AES-256-GCM key for street_order_secrets, derived (HKDF-SHA256) from the Worker's AUTH_SECRET. */
export async function streetSecretKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("AUTH_SECRET is not set");
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("anchorium-pulse/street-checkout"), info: enc.encode("secrets/v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(key: CryptoKey, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain)));
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}

export async function unseal(key: CryptoKey, sealed: string): Promise<string> {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("bad sealed value");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, key, fromB64url(ct)));
}

// ───────────────────────────── state machine ─────────────────────────────

export const STREET_STATUSES = ["DRAFT", "LOCKED", "ACCEPTED", "UPI_PAID", "SETTLED", "DISPUTED", "REFUNDED", "NEUTRAL_REFUND", "CANCELLED", "EXPIRED"] as const;
export type StreetStatus = (typeof STREET_STATUSES)[number];

/** Direct transitions. LAPSED is an event (ACCEPTED → LOCKED, or → CANCELLED once acceptBy has passed). */
export const STREET_TRANSITIONS: Record<StreetStatus, readonly StreetStatus[]> = {
  DRAFT: ["LOCKED", "EXPIRED"],
  LOCKED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["UPI_PAID", "LOCKED", "CANCELLED"],
  UPI_PAID: ["SETTLED", "DISPUTED"],
  DISPUTED: ["SETTLED", "REFUNDED", "NEUTRAL_REFUND"],
  SETTLED: [],
  REFUNDED: [],
  NEUTRAL_REFUND: [],
  CANCELLED: [],
  EXPIRED: [],
};
export const TERMINAL = new Set<StreetStatus>(["SETTLED", "REFUNDED", "NEUTRAL_REFUND", "CANCELLED", "EXPIRED"]);
const ACTIVE: StreetStatus[] = ["LOCKED", "ACCEPTED", "UPI_PAID", "DISPUTED"];

export function canTransition(from: StreetStatus, to: StreetStatus): boolean {
  return STREET_TRANSITIONS[from].includes(to);
}

/** True if `to` can follow `from` in one or more steps (the chain may be several steps ahead of the database). */
export function reachable(from: StreetStatus, to: StreetStatus): boolean {
  if (from === to) return true;
  const seen = new Set<StreetStatus>([from]);
  const queue: StreetStatus[] = [from];
  while (queue.length) {
    for (const n of STREET_TRANSITIONS[queue.shift() as StreetStatus]) {
      if (n === to) return true;
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return false;
}

export class StreetConflict extends Error {}

// ───────────────────────────── chain + ledger interfaces ─────────────────────────────

/** PulseCheckout.Status */
export const CHAIN_STATUS = { NONE: 0, OPEN: 1, ACCEPTED: 2, PAID: 3, COMPLETED: 4, CANCELLED: 5, DISPUTED: 6, REFUNDED: 7 } as const;
const CHAIN_STATUS_NAME = ["NONE", "OPEN", "ACCEPTED", "PAID", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED"];
const COMPLETED_BY = ["BUYER_CONFIRM", "FINALIZE", "ARBITER"];

export type OnchainOrder = {
  status: number;
  buyer: string;
  helper: string;
  token: string;
  amount: bigint;
  fee: bigint;
  bond: bigint;
  fiatMinor: bigint;
  vendorCommit: string;
  utrHash: string;
  acceptBy: number;
  payBy: number;
  confirmBy: number;
  resolveBy: number;
};
export type CheckoutLog = { name: string; args: Record<string, unknown> };
/** A mined transaction with only the decoded logs that came from the PulseCheckout contract. */
export type CheckoutTx = { hash: string; ok: boolean; from: string; to: string | null; blockNumber: bigint; blockTime: number; logs: CheckoutLog[] };
export type FoundEvent = { txHash: string; blockNumber: bigint; blockTime: number; args: Record<string, unknown> };

export interface StreetChain {
  /** PulseCheckout address (lower-case or checksummed). */
  readonly address: string;
  readonly usdt: string;
  getTx(hash: string): Promise<CheckoutTx | null>;
  getOrder(id: bigint): Promise<OnchainOrder>;
  isAgentHolder(addr: string): Promise<boolean>;
  helperStats(addr: string): Promise<{ registered: boolean; completedCount: number; lostDisputes: number; handle: string }>;
  owed(token: string, addr: string): Promise<bigint>;
  arbiter(): Promise<string>;
  maxOrderUsdE8(): Promise<bigint>;
  findEvent(name: "OrderCompleted" | "OrderRefunded" | "OrderCancelled", id: bigint, fromBlock: bigint | null): Promise<FoundEvent | null>;
}

export class LedgerError extends Error {
  readonly retryable: boolean;
  readonly status: number;
  constructor(message: string, retryable: boolean, status = 0) {
    super(message);
    this.retryable = retryable;
    this.status = status;
  }
}

/** Stripe Payment Records (POST /v1/payment_records/report_payment and /:id/report_refund). */
export interface StreetLedger {
  reportPayment(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string }>;
  reportRefund(recordId: string, params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string }>;
}

export type StreetDeps = {
  db: D1Database;
  chainId: number;
  /** null until PULSE_CHECKOUT_ADDRESS is set: the lock / accept actions say "Needs the PulseCheckout contract". */
  chain: StreetChain | null;
  /** null when Stripe isn't configured: settled orders wait in PENDING_RETRY until it is. */
  ledger: StreetLedger | null;
  key: CryptoKey;
  now: () => number;
  /** A Stripe Custom Payment Method Type id (cpmt_…). When set it replaces the display name on Payment Records. */
  paymentMethodType?: string | null;
};

export type Actor = { sub: string; wallet: string | null } | null;

// ───────────────────────────── rows + views ─────────────────────────────

export type OrderRow = {
  id: string;
  chain_id: number;
  checkout: string | null;
  onchain_id: string | null;
  status: StreetStatus;
  traveler: string;
  traveler_sub: string;
  helper: string | null;
  token: StreetToken;
  amount_inr_paise: number;
  fee_inr_paise: number;
  fee_bps: number;
  amount_wei: string;
  fee_wei: string;
  bond_wei: string | null;
  usd_e8: string;
  inr_per_usd_e8: string;
  bnb_usd_e8: string | null;
  price_source: string;
  quote_expires_at: number;
  accept_by: number;
  upi_hash: string;
  utr_hash: string | null;
  area: string | null;
  lock_tx: string | null;
  lock_block_time: number | null;
  accept_tx: string | null;
  accepted_at: number | null;
  upi_deadline: number | null;
  paid_tx: string | null;
  paid_block: number | null;
  confirm_by: number | null;
  dispute_tx: string | null;
  resolve_by: number | null;
  settle_tx: string | null;
  settle_block_time: number | null;
  settled_by: string | null;
  refund_tx: string | null;
  end_tx: string | null;
  stripe_payment_record_id: string | null;
  stripe_sync_status: string;
  synced_at: number;
  purge_at: number | null;
  pii_purged_at: number | null;
  created_at: number;
  updated_at: number;
};
type SecretsRow = {
  order_id: string;
  upi_id: string;
  merchant_name: string | null;
  salt: string;
  utr: string | null;
  vendor_confirm_token_hash: string | null;
  vendor_confirm_token: string | null;
  vendor_confirmed_state: string | null;
  vendor_confirmed_at: number | null;
  purge_at: number | null;
};

export type Role = "traveler" | "helper" | "arbiter" | "public";

export type LockParams = {
  checkout: string;
  /** createOrder(token, amount, fee, fiatMinor, vendorCommit, acceptBy); for BNB send amount + fee as value. */
  token: string;
  amountWei: string;
  feeWei: string;
  totalWei: string;
  value: string;
  fiatMinor: string;
  vendorCommit: string;
  acceptBy: number;
  quoteExpiresAt: number;
};

const lower = (a: string | null | undefined) => (a ? a.toLowerCase() : null);
const isZeroAddr = (a: string | null | undefined) => !a || a.toLowerCase() === ZERO_ADDRESS;
const nowSec = (deps: StreetDeps) => Math.floor(deps.now() / 1000);

/** An order lives in the PulseCheckout it was locked in. A redeployed contract numbers orders afresh: never mix them. */
function onThisContract(deps: StreetDeps, row: OrderRow): boolean {
  return !!deps.chain && (!row.onchain_id || row.checkout === deps.chain.address.toLowerCase());
}
const OLD_CONTRACT = "This order belongs to an earlier PulseCheckout contract, so it can't change here any more.";

export function lockParams(row: OrderRow, chain: StreetChain): LockParams {
  const amount = BigInt(row.amount_wei);
  const fee = BigInt(row.fee_wei);
  return {
    checkout: chain.address,
    token: row.token === "NATIVE" ? ZERO_ADDRESS : chain.usdt,
    amountWei: row.amount_wei,
    feeWei: row.fee_wei,
    totalWei: (amount + fee).toString(),
    value: row.token === "NATIVE" ? (amount + fee).toString() : "0",
    fiatMinor: String(row.amount_inr_paise),
    vendorCommit: row.upi_hash,
    acceptBy: row.accept_by,
    quoteExpiresAt: row.quote_expires_at,
  };
}

function baseView(row: OrderRow, role: Role) {
  return {
    id: row.id,
    role,
    status: row.status,
    token: row.token,
    coin: COIN_OF[row.token],
    amountInrPaise: row.amount_inr_paise,
    feeInrPaise: row.fee_inr_paise,
    feeBps: row.fee_bps,
    amountWei: row.amount_wei,
    feeWei: row.fee_wei,
    bondWei: row.bond_wei,
    usdE8: row.usd_e8,
    area: row.area,
    onchainId: row.onchain_id,
    checkout: row.checkout,
    acceptBy: row.accept_by,
    quoteExpiresAt: row.quote_expires_at,
    upiDeadline: row.upi_deadline,
    confirmBy: row.confirm_by,
    resolveBy: row.resolve_by,
    helper: row.helper,
    settledBy: row.settled_by,
    upiHash: row.upi_hash,
    utrHash: row.utr_hash,
    txs: { lock: row.lock_tx, accept: row.accept_tx, paid: row.paid_tx, dispute: row.dispute_tx, settle: row.settle_tx, refund: row.refund_tx, end: row.end_tx },
    ledger: { status: row.stripe_sync_status, paymentRecordId: row.stripe_payment_record_id },
    piiPurged: !!row.pii_purged_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export type StreetOrderView = ReturnType<typeof baseView> & {
  traveler?: string;
  shop?: { upiMasked: string; name: string | null } | null;
  lock?: LockParams | null;
  vendorConfirm?: { token: string; answer: string | null } | null;
  vendorAnswer?: string | null;
  utrLast4?: string | null;
};

async function loadRow(deps: StreetDeps, id: string): Promise<OrderRow | null> {
  return deps.db.prepare("SELECT * FROM street_orders WHERE id = ?1").bind(id).first<OrderRow>();
}
async function loadSecrets(deps: StreetDeps, id: string): Promise<SecretsRow | null> {
  return deps.db.prepare("SELECT * FROM street_order_secrets WHERE order_id = ?1").bind(id).first<SecretsRow>();
}

async function viewFor(deps: StreetDeps, row: OrderRow, role: Role): Promise<StreetOrderView> {
  const v: StreetOrderView = baseView(row, role);
  if (role === "public") return v;
  const s = await loadSecrets(deps, row.id);
  v.traveler = row.traveler;
  v.vendorAnswer = s?.vendor_confirmed_state ?? null;
  v.utrLast4 = s?.utr && row.utr_hash ? (await unseal(deps.key, s.utr)).slice(-4) : null;
  if (role === "traveler") {
    v.shop = s ? { upiMasked: maskVpa(await unseal(deps.key, s.upi_id)), name: s.merchant_name ? await unseal(deps.key, s.merchant_name) : null } : null;
    v.lock = row.status === "DRAFT" && deps.chain ? lockParams(row, deps.chain) : null;
    v.vendorConfirm =
      s?.vendor_confirm_token && ["ACCEPTED", "UPI_PAID", "DISPUTED"].includes(row.status)
        ? { token: await unseal(deps.key, s.vendor_confirm_token), answer: s.vendor_confirmed_state }
        : null;
  }
  return v;
}

const arbiterCache = new Map<string, { at: number; arbiter: string }>();
async function isArbiter(deps: StreetDeps, wallet: string): Promise<boolean> {
  if (!deps.chain) return false;
  const key = deps.chain.address.toLowerCase();
  let hit = arbiterCache.get(key);
  if (!hit || deps.now() - hit.at > 60_000) {
    hit = { at: deps.now(), arbiter: (await deps.chain.arbiter()).toLowerCase() };
    arbiterCache.set(key, hit);
  }
  return hit.arbiter === wallet.toLowerCase();
}

async function roleOf(deps: StreetDeps, row: OrderRow, actor: Actor): Promise<Role> {
  const w = lower(actor?.wallet);
  if (!w) return "public";
  if (w === row.traveler) return "traveler";
  if (row.helper && w === row.helper) return "helper";
  if (await isArbiter(deps, w).catch(() => false)) return "arbiter";
  return "public";
}

async function addEvent(deps: StreetDeps, orderId: string, e: { kind: string; from?: string | null; to?: string | null; tx?: string | null; actor?: string | null; detail?: string | null }) {
  await deps.db
    .prepare("INSERT INTO street_order_events (order_id, kind, from_status, to_status, tx_hash, actor, detail, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
    .bind(orderId, e.kind, e.from ?? null, e.to ?? null, e.tx ?? null, e.actor ?? null, e.detail ?? null, deps.now())
    .run();
}

type Patch = Partial<Omit<OrderRow, "id" | "status">>;

async function updateFields(deps: StreetDeps, id: string, patch: Patch): Promise<void> {
  const cols = Object.keys(patch) as (keyof Patch)[];
  if (!cols.length) return;
  await deps.db
    .prepare(`UPDATE street_orders SET ${cols.map((c, i) => `${c} = ?${i + 2}`).join(", ")} WHERE id = ?1`)
    .bind(id, ...cols.map((c) => patch[c] ?? null))
    .run();
}

/** Moves an order to `to` (validated against the state graph, guarded by the current status) and logs the event. */
async function moveTo(deps: StreetDeps, row: OrderRow, to: StreetStatus, patch: Patch, ev: { kind?: string; tx?: string | null; actor?: string | null; detail?: string | null }): Promise<OrderRow> {
  if (!reachable(row.status, to)) throw new StreetConflict(`This order is ${row.status}; it can't become ${to}.`);
  const fields: Patch & { status: StreetStatus; updated_at: number } = { ...patch, status: to, updated_at: deps.now() };
  const cols = Object.keys(fields) as (keyof typeof fields)[];
  const res = await deps.db
    .prepare(`UPDATE street_orders SET ${cols.map((c, i) => `${c} = ?${i + 3}`).join(", ")} WHERE id = ?1 AND status = ?2`)
    .bind(row.id, row.status, ...cols.map((c) => fields[c] ?? null))
    .run();
  if (!res.meta.changes) throw new StreetConflict("This order changed at the same moment. Refresh and try again.");
  await addEvent(deps, row.id, { kind: ev.kind ?? to, from: row.status, to, tx: ev.tx ?? null, actor: ev.actor ?? null, detail: ev.detail ?? null });
  return { ...row, ...fields } as OrderRow;
}

async function schedulePurge(deps: StreetDeps, orderId: string, afterMs: number): Promise<void> {
  const at = deps.now() + afterMs;
  await deps.db.prepare("UPDATE street_orders SET purge_at = ?2 WHERE id = ?1").bind(orderId, at).run();
  await deps.db.prepare("UPDATE street_order_secrets SET purge_at = ?2 WHERE order_id = ?1").bind(orderId, at).run();
}

/** A fresh one-time vendor-confirm token each time a (new) helper accepts; the previous answer no longer applies. */
async function rotateVendorConfirm(deps: StreetDeps, orderId: string): Promise<void> {
  const token = randomHex(24).slice(2);
  await deps.db
    .prepare("UPDATE street_order_secrets SET vendor_confirm_token_hash = ?2, vendor_confirm_token = ?3, vendor_confirmed_state = NULL, vendor_confirmed_at = NULL WHERE order_id = ?1")
    .bind(orderId, await sha256Hex(`street-vendor:${token}`), await seal(deps.key, token))
    .run();
}
async function clearVendorConfirm(deps: StreetDeps, orderId: string): Promise<void> {
  await deps.db
    .prepare("UPDATE street_order_secrets SET vendor_confirm_token_hash = NULL, vendor_confirm_token = NULL, vendor_confirmed_state = NULL, vendor_confirmed_at = NULL WHERE order_id = ?1")
    .bind(orderId)
    .run();
}

function logOf(tx: CheckoutTx | null, name: string, id: bigint): CheckoutLog | null {
  return tx?.logs.find((l) => l.name === name && typeof l.args.id === "bigint" && l.args.id === id) ?? null;
}

function chainTarget(o: OnchainOrder, refundedByArbiter: boolean | null): StreetStatus {
  switch (o.status) {
    case CHAIN_STATUS.OPEN:
      return "LOCKED";
    case CHAIN_STATUS.ACCEPTED:
      return "ACCEPTED";
    case CHAIN_STATUS.PAID:
      return "UPI_PAID";
    case CHAIN_STATUS.COMPLETED:
      return "SETTLED";
    case CHAIN_STATUS.CANCELLED:
      return "CANCELLED";
    case CHAIN_STATUS.DISPUTED:
      return "DISPUTED";
    case CHAIN_STATUS.REFUNDED:
      return refundedByArbiter === false ? "NEUTRAL_REFUND" : "REFUNDED";
    default:
      throw new StreetConflict("PulseCheckout has no order with this id.");
  }
}

/**
 * Brings the database in line with the on-chain order (the source of truth). `hint` is a transaction the caller just
 * sent, used for tx hashes and times; without one, the cron and reads still catch up from the chain state alone.
 */
async function applyChain(deps: StreetDeps, row: OrderRow, o: OnchainOrder, hint: CheckoutTx | null, actor: string | null): Promise<OrderRow> {
  const chain = deps.chain as StreetChain;
  const id = BigInt(row.onchain_id as string);
  const now = deps.now();
  let cur = row;
  const chainHelper = isZeroAddr(o.helper) ? null : (lower(o.helper) as string);

  // A helper we had on record is gone (or replaced): the 15-minute UPI window lapsed.
  if (cur.status === "ACCEPTED" && cur.helper && chainHelper !== cur.helper) {
    const cancelled = o.status === CHAIN_STATUS.CANCELLED;
    const lapsed = logOf(hint, "OrderLapsed", id);
    cur = await moveTo(deps, cur, cancelled ? "CANCELLED" : "LOCKED", { helper: null, accept_tx: null, accepted_at: null, upi_deadline: null, ...(cancelled && hint ? { end_tx: hint.hash } : {}) }, {
      kind: "LAPSED",
      tx: lapsed ? (hint as CheckoutTx).hash : null,
      actor,
      detail: cancelled ? "UPI window passed after the accept window: traveler refunded, 10% of the bond to the traveler" : "UPI window passed: 10% of the bond to the traveler, order open again",
    });
    await clearVendorConfirm(deps, cur.id);
    if (cancelled) {
      await schedulePurge(deps, cur.id, PURGE_AFTER_MS);
      return (await loadRow(deps, cur.id)) as OrderRow;
    }
  }

  let refundedByArbiter: boolean | null = null;
  let refundEvent: FoundEvent | null = null;
  if (o.status === CHAIN_STATUS.REFUNDED) {
    const l = logOf(hint, "OrderRefunded", id);
    if (l) refundedByArbiter = l.args.byArbiter === true;
    else if (cur.status !== "REFUNDED" && cur.status !== "NEUTRAL_REFUND") {
      refundEvent = await chain.findEvent("OrderRefunded", id, cur.paid_block !== null ? BigInt(cur.paid_block) : null);
      refundedByArbiter = refundEvent ? refundEvent.args.byArbiter === true : null;
    }
  }
  const target = chainTarget(o, refundedByArbiter);

  const patch: Patch = {
    helper: chainHelper,
    bond_wei: o.bond.toString(),
    upi_deadline: o.payBy || null,
    confirm_by: o.confirmBy || null,
    resolve_by: o.resolveBy || null,
    utr_hash: !o.utrHash || o.utrHash === ZERO_HASH ? null : o.utrHash.toLowerCase(),
    synced_at: now,
  };
  const accepted = logOf(hint, "OrderAccepted", id);
  if (accepted && hint) Object.assign(patch, { accept_tx: hint.hash, accepted_at: hint.blockTime });
  const paid = logOf(hint, "OrderPaid", id);
  if (paid && hint) Object.assign(patch, { paid_tx: hint.hash, paid_block: Number(hint.blockNumber) });
  if (logOf(hint, "OrderDisputed", id) && hint) patch.dispute_tx = hint.hash;
  const completed = logOf(hint, "OrderCompleted", id);
  if (completed && hint) Object.assign(patch, { settle_tx: hint.hash, settle_block_time: hint.blockTime, settled_by: COMPLETED_BY[Number(completed.args.by)] ?? null });
  if (logOf(hint, "OrderRefunded", id) && hint) patch.refund_tx = hint.hash;
  else if (refundEvent) patch.refund_tx = refundEvent.txHash;
  if (logOf(hint, "OrderCancelled", id) && hint) patch.end_tx = hint.hash;

  if (target === "SETTLED" && !patch.settle_tx && !cur.settle_tx) {
    const ev = await chain.findEvent("OrderCompleted", id, cur.paid_block !== null ? BigInt(cur.paid_block) : null);
    if (ev) Object.assign(patch, { settle_tx: ev.txHash, settle_block_time: ev.blockTime, settled_by: COMPLETED_BY[Number(ev.args.by)] ?? null });
  }

  if (target === cur.status) {
    await updateFields(deps, cur.id, patch);
    return { ...cur, ...patch } as OrderRow;
  }
  if (!reachable(cur.status, target)) {
    throw new StreetConflict(`On-chain this order is ${CHAIN_STATUS_NAME[o.status]}, which can't follow ${cur.status} here.`);
  }
  const newHelper = !!chainHelper && chainHelper !== cur.helper;
  cur = await moveTo(deps, cur, target, patch, { tx: hint?.hash ?? null, actor: actor ?? "chain" });
  if (newHelper) await rotateVendorConfirm(deps, cur.id);
  if (TERMINAL.has(target)) await schedulePurge(deps, cur.id, PURGE_AFTER_MS);
  if (target === "SETTLED") await syncLedger(deps, cur.id, "payment");
  if (target === "REFUNDED" || target === "NEUTRAL_REFUND") await syncLedger(deps, cur.id, "refund");
  return (await loadRow(deps, cur.id)) as OrderRow;
}

async function syncRow(deps: StreetDeps, row: OrderRow, hint: CheckoutTx | null, actor: string | null): Promise<OrderRow> {
  if (!deps.chain || !row.onchain_id || TERMINAL.has(row.status) || !onThisContract(deps, row)) return row;
  const o = await deps.chain.getOrder(BigInt(row.onchain_id));
  return applyChain(deps, row, o, hint, actor);
}

const TX_RE = /^0x[0-9a-fA-F]{64}$/;
function txArg(raw: unknown): string | null {
  return typeof raw === "string" && TX_RE.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

async function wrap(fn: () => Promise<ApiResult>): Promise<ApiResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StreetConflict) return fail(409, e.message);
    throw e;
  }
}

// ───────────────────────────── traveler: quote, draft, lock ─────────────────────────────

/** POST /parse-qr: validate the QR / UPI ID and preview the quote in both coins. Works without the contract. */
export function previewQuote(raw: Record<string, unknown>, prices: Prices | null, nowS: number, maxOrderUsdE8: bigint): ApiResult {
  const target = parseUpiInput(raw.qr ?? raw.upi);
  if (!target.ok) return fail(400, target.error);
  const feeBps = parseFeeBps(raw.feeBps);
  if (feeBps === null) return fail(400, "The helper fee is 1–2 % (100–200 basis points).");
  const amountPaise = target.value.amountPaise ?? (raw.amountInr === undefined || raw.amountInr === "" ? null : inrToPaise(raw.amountInr));
  const shop = { upiMasked: maskVpa(target.value.vpa), name: target.value.name, amountPaise: target.value.amountPaise, source: target.value.source };
  if (amountPaise === null) return ok({ shop, quotes: null, note: "Enter the amount to see the quote." });
  const err = checkStreetAmount(amountPaise);
  if (err) return fail(400, err, { shop });
  if (!prices) return fail(503, "Today's rupee rate is unavailable. Try again in a moment.", { shop });
  const quotes: Record<string, StreetQuote | { error: string }> = {};
  for (const token of ["USDT", "NATIVE"] as const) {
    const q = computeQuote({ amountPaise, feeBps, token }, prices, nowS, maxOrderUsdE8);
    quotes[token] = q.ok ? q.value : { error: q.error };
  }
  return ok({ shop, quotes, feePaise: helperFeePaise(amountPaise, feeBps) });
}

export async function createDraft(deps: StreetDeps, actor: Actor, raw: Record<string, unknown>, prices: Prices | null, maxOrderUsdE8: bigint): Promise<ApiResult> {
  if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
  const wallet = lower(actor?.wallet);
  if (!actor || !wallet) return fail(401, "Sign in with your wallet first: it's the wallet that locks the crypto.");
  const target = parseUpiInput(raw.qr ?? raw.upi);
  if (!target.ok) return fail(400, target.error);
  const typed = raw.amountInr === undefined || raw.amountInr === "" ? null : inrToPaise(raw.amountInr);
  if (target.value.amountPaise !== null && typed !== null && typed !== target.value.amountPaise) {
    return fail(400, `The shop's QR sets the amount to ₹${(target.value.amountPaise / 100).toFixed(2)}.`);
  }
  const amountPaise = target.value.amountPaise ?? typed;
  const amountErr = checkStreetAmount(amountPaise);
  if (amountErr) return fail(400, amountErr);
  const token = parseToken(raw.token);
  if (!token) return fail(400, "Pick BNB or USDT.");
  const feeBps = parseFeeBps(raw.feeBps);
  if (feeBps === null) return fail(400, "The helper fee is 1–2 % (100–200 basis points).");
  if (!prices) return fail(503, "Today's rupee rate is unavailable. Try again in a moment.");
  const now = deps.now();
  const recent = await deps.db
    .prepare("SELECT count(*) AS n FROM street_orders WHERE traveler = ?1 AND status = 'DRAFT' AND created_at > ?2")
    .bind(wallet, now - 3_600_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_OPEN_DRAFTS_PER_HOUR) return fail(429, "Too many unlocked drafts. Lock or wait for one to expire first.");
  const q = computeQuote({ amountPaise: amountPaise as number, feeBps, token }, prices, Math.floor(now / 1000), maxOrderUsdE8);
  if (!q.ok) return fail(400, q.error);
  const salt = newSalt();
  const commit = vendorCommitOf(salt, target.value.vpa);
  const id = `S${randomHex(8).slice(2).toUpperCase()}`;
  const s = Math.floor(now / 1000);
  await deps.db
    .prepare(
      `INSERT INTO street_orders (id, chain_id, checkout, status, traveler, traveler_sub, token, amount_inr_paise, fee_inr_paise, fee_bps, amount_wei, fee_wei,
        usd_e8, inr_per_usd_e8, bnb_usd_e8, price_source, quote_expires_at, accept_by, upi_hash, area, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'DRAFT', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20)`,
    )
    .bind(
      id,
      deps.chainId,
      deps.chain.address.toLowerCase(),
      wallet,
      actor.sub,
      token,
      q.value.amountPaise,
      q.value.feePaise,
      feeBps,
      q.value.amountWei,
      q.value.feeWei,
      q.value.usdE8,
      q.value.inrPerUsdE8,
      q.value.bnbUsdE8,
      q.value.source,
      q.value.expiresAt,
      s + ACCEPT_WINDOW_SEC,
      commit,
      cleanArea(raw.area),
      now,
    )
    .run();
  await deps.db
    .prepare("INSERT INTO street_order_secrets (order_id, upi_id, merchant_name, salt) VALUES (?1, ?2, ?3, ?4)")
    .bind(id, await seal(deps.key, target.value.vpa), target.value.name ? await seal(deps.key, target.value.name) : null, await seal(deps.key, salt))
    .run();
  await addEvent(deps, id, { kind: "DRAFTED", to: "DRAFT", actor: wallet, detail: `${q.value.coin}, ₹${(q.value.amountPaise / 100).toFixed(2)} + ₹${(q.value.feePaise / 100).toFixed(2)} fee` });
  const row = (await loadRow(deps, id)) as OrderRow;
  return ok({ order: await viewFor(deps, row, "traveler"), quote: q.value, lock: lockParams(row, deps.chain) });
}

/** POST /orders/:id/quote: a fresh quote (and accept deadline) for a draft whose quote expired. Same UPI hash. */
export async function requote(deps: StreetDeps, actor: Actor, id: string, raw: Record<string, unknown>, prices: Prices | null, maxOrderUsdE8: bigint): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    const row = await loadRow(deps, id);
    if (!row || lower(actor?.wallet) !== row.traveler) return fail(404, "Order not found.");
    if (row.status !== "DRAFT") return fail(409, `This order is ${row.status}; only a draft can be re-quoted.`);
    const token = raw.token === undefined ? row.token : parseToken(raw.token);
    if (!token) return fail(400, "Pick BNB or USDT.");
    if (!prices) return fail(503, "Today's rupee rate is unavailable. Try again in a moment.");
    const s = nowSec(deps);
    const q = computeQuote({ amountPaise: row.amount_inr_paise, feeBps: row.fee_bps, token }, prices, s, maxOrderUsdE8);
    if (!q.ok) return fail(400, q.error);
    const patch: Patch = {
      token,
      amount_wei: q.value.amountWei,
      fee_wei: q.value.feeWei,
      usd_e8: q.value.usdE8,
      inr_per_usd_e8: q.value.inrPerUsdE8,
      bnb_usd_e8: q.value.bnbUsdE8,
      price_source: q.value.source,
      quote_expires_at: q.value.expiresAt,
      accept_by: s + ACCEPT_WINDOW_SEC,
    };
    const next = await moveTo(deps, row, "DRAFT", patch, { kind: "REQUOTED", actor: row.traveler });
    return ok({ order: await viewFor(deps, next, "traveler"), quote: q.value, lock: lockParams(next, deps.chain) });
  });
}

/** POST /orders/:id/verify-lock {txHash}: the createOrder transaction, checked against this draft, moves it to LOCKED. */
export async function verifyLock(deps: StreetDeps, actor: Actor, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    const wallet = lower(actor?.wallet);
    if (!wallet) return fail(401, "Sign in with the wallet that locked the crypto.");
    const row = await loadRow(deps, id);
    if (!row || row.traveler !== wallet) return fail(404, "Order not found.");
    const txHash = txArg(raw.txHash);
    if (!txHash) return fail(400, "txHash must be the createOrder transaction hash.");
    if (row.status !== "DRAFT") {
      if (row.lock_tx === txHash) return ok({ order: await viewFor(deps, row, "traveler"), already: true });
      return fail(409, `This order is already ${row.status}.`);
    }
    const tx = await deps.chain.getTx(txHash);
    if (!tx) return fail(404, "That transaction isn't on BNB Smart Chain yet. Try again in a few seconds.");
    if (!tx.ok) return fail(400, "That transaction failed on-chain, so nothing is locked.");
    if (lower(tx.to) !== deps.chain.address.toLowerCase()) return fail(400, "That transaction isn't a PulseCheckout call.");
    const created = tx.logs.find((l) => l.name === "OrderCreated");
    if (!created) return fail(400, "That transaction didn't create a PulseCheckout order.");
    const a = created.args;
    const tokenAddr = row.token === "NATIVE" ? ZERO_ADDRESS : deps.chain.usdt.toLowerCase();
    const matches =
      lower(a.buyer as string) === row.traveler &&
      lower(a.token as string) === tokenAddr &&
      a.amount === BigInt(row.amount_wei) &&
      a.fee === BigInt(row.fee_wei) &&
      a.fiatMinor === BigInt(row.amount_inr_paise) &&
      lower(a.vendorCommit as string) === row.upi_hash.toLowerCase() &&
      a.acceptBy === BigInt(row.accept_by);
    if (!matches) return fail(409, "That lock doesn't match this order's quote. Cancel it on-chain for a full refund, then start again.", { onchainId: String(a.id) });
    if (tx.blockTime > row.quote_expires_at + LOCK_GRACE_SEC) {
      return fail(409, "That lock used an expired quote. Cancel it on-chain for a full refund, then start again.", { onchainId: String(a.id) });
    }
    const onchainId = a.id as bigint;
    const taken = await deps.db
      .prepare("SELECT id FROM street_orders WHERE chain_id = ?1 AND checkout = ?2 AND onchain_id = ?3")
      .bind(deps.chainId, deps.chain.address.toLowerCase(), onchainId.toString())
      .first<{ id: string }>();
    if (taken && taken.id !== row.id) return fail(409, "That on-chain order belongs to another order.");
    let next = await moveTo(deps, row, "LOCKED", { checkout: deps.chain.address.toLowerCase(), onchain_id: onchainId.toString(), lock_tx: txHash, lock_block_time: tx.blockTime, bond_wei: (a.bond as bigint).toString() }, { tx: txHash, actor: wallet });
    next = await syncRow(deps, next, null, "chain");
    return ok({ order: await viewFor(deps, next, "traveler") });
  });
}

// ───────────────────────────── helpers ─────────────────────────────

export type OpenOrder = {
  id: string;
  onchainId: string;
  coin: "BNB" | "USDT";
  token: StreetToken;
  amountInrPaise: number;
  feeInrPaise: number;
  amountWei: string;
  feeWei: string;
  bondWei: string | null;
  area: string | null;
  acceptBy: number;
  lockedAt: number | null;
};

/** GET /helper/open-orders: LOCKED orders a helper can accept. No shop details: amount, coin, fee, area and deadline. */
export async function listOpenOrders(deps: StreetDeps): Promise<ApiResult> {
  if (!deps.chain) return ok({ orders: [], needsContract: true });
  const { results } = await deps.db
    .prepare("SELECT * FROM street_orders WHERE status = 'LOCKED' AND onchain_id IS NOT NULL AND accept_by > ?1 AND chain_id = ?2 AND checkout = ?3 ORDER BY created_at DESC LIMIT 50")
    .bind(nowSec(deps), deps.chainId, deps.chain.address.toLowerCase())
    .all<OrderRow>();
  const orders: OpenOrder[] = results.map((r) => ({
    id: r.id,
    onchainId: r.onchain_id as string,
    coin: COIN_OF[r.token],
    token: r.token,
    amountInrPaise: r.amount_inr_paise,
    feeInrPaise: r.fee_inr_paise,
    amountWei: r.amount_wei,
    feeWei: r.fee_wei,
    bondWei: r.bond_wei,
    area: r.area,
    acceptBy: r.accept_by,
    lockedAt: r.lock_block_time,
  }));
  return ok({ orders });
}

/** GET /helper/me: the Agent ID gate, the helper's on-chain record and anything owed to them. */
export async function helperMe(deps: StreetDeps, actor: Actor): Promise<ApiResult> {
  if (!deps.chain) return ok({ needsContract: true });
  const wallet = lower(actor?.wallet);
  if (!wallet) return fail(401, "Sign in with your Agent ID wallet.");
  const [agentHolder, stats, owedNative, owedUsdt, arbiter] = await Promise.all([
    deps.chain.isAgentHolder(wallet),
    deps.chain.helperStats(wallet),
    deps.chain.owed(ZERO_ADDRESS, wallet),
    deps.chain.owed(deps.chain.usdt, wallet),
    isArbiter(deps, wallet).catch(() => false),
  ]);
  return ok({ wallet, agentHolder, ...stats, arbiter, owed: { NATIVE: owedNative.toString(), USDT: owedUsdt.toString() } });
}

/**
 * POST /orders/:id/reveal-upi: the shop's UPI ID and name, only for the signed-in (SIWE) wallet that PulseCheckout says
 * accepted this order with its bond locked, and that holds an Agent ID. Everyone else gets 403.
 */
export async function revealUpi(deps: StreetDeps, actor: Actor, id: string): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    const wallet = lower(actor?.wallet);
    if (!wallet) return fail(401, "Sign in with your Agent ID wallet (a signed message) to see the shop's UPI ID.");
    let row = await loadRow(deps, id);
    if (!row) return fail(404, "Order not found.");
    const denied = fail(403, "The shop's UPI ID is shown only to the helper whose bond is locked on-chain for this order.");
    if (!row.onchain_id || TERMINAL.has(row.status) || !onThisContract(deps, row)) return denied;
    const o = await deps.chain.getOrder(BigInt(row.onchain_id));
    row = await applyChain(deps, row, o, null, "chain");
    if (o.status !== CHAIN_STATUS.ACCEPTED && o.status !== CHAIN_STATUS.PAID) return denied;
    if (lower(o.helper) !== wallet || o.bond <= 0n) return denied;
    if (!(await deps.chain.isAgentHolder(wallet))) return fail(403, "This wallet no longer holds an Agent ID.");
    const s = await loadSecrets(deps, row.id);
    if (!s) return fail(410, "This order's shop details were deleted.");
    const upiId = await unseal(deps.key, s.upi_id);
    const merchantName = s.merchant_name ? await unseal(deps.key, s.merchant_name) : null;
    await addEvent(deps, row.id, { kind: "UPI_REVEALED", actor: wallet, detail: "shop UPI ID shown to the bonded helper" });
    return ok({
      upiId,
      merchantName,
      amountInrPaise: row.amount_inr_paise,
      upiDeadline: o.payBy,
      upiLink: upiPayLink(upiId, merchantName, row.amount_inr_paise, `Pulse ${row.id}`),
      status: row.status,
    });
  });
}

/**
 * POST /orders/:id/submit-utr. Step 1 {utr}: checks the 12-digit UTR, stores it sealed and returns the salted utrHash
 * for markPaid. Step 2 {txHash}: verifies the markPaid transaction carries that hash and moves the order to UPI_PAID.
 */
export async function submitUtr(deps: StreetDeps, actor: Actor, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    const wallet = lower(actor?.wallet);
    if (!wallet) return fail(401, "Sign in with your Agent ID wallet.");
    let row = await loadRow(deps, id);
    if (!row) return fail(404, "Order not found.");
    if (!row.onchain_id) return fail(409, `This order is ${row.status}; it takes a UTR only after a helper accepts it.`);
    if (!onThisContract(deps, row)) return fail(409, OLD_CONTRACT);
    const txHash = raw.txHash === undefined ? null : txArg(raw.txHash);
    if (raw.txHash !== undefined && !txHash) return fail(400, "txHash must be the markPaid transaction hash.");
    if (txHash && row.paid_tx === txHash) return ok({ order: await viewFor(deps, row, await roleOf(deps, row, actor)), already: true });
    const onchainId = BigInt(row.onchain_id);

    if (txHash) {
      // Step 2: verify the markPaid transaction first (the chain is already PAID, so don't sync before checking it).
      if (!reachable(row.status, "UPI_PAID")) return fail(409, `This order is ${row.status}; it can't move to UPI paid.`);
      const s = await loadSecrets(deps, row.id);
      if (!s) return fail(410, "This order's details were deleted.");
      if (!s.utr) return fail(409, "Enter the UTR here first, then send markPaid with the hash it gives you.");
      const tx = await deps.chain.getTx(txHash);
      if (!tx) return fail(404, "That transaction isn't on BNB Smart Chain yet. Try again in a few seconds.");
      if (!tx.ok) return fail(400, "That transaction failed on-chain.");
      const paid = logOf(tx, "OrderPaid", onchainId);
      if (!paid) return fail(400, "That transaction isn't markPaid for this order.");
      if (lower(paid.args.helper as string) !== wallet) return fail(403, "That markPaid came from another wallet.");
      const expected = utrHashOf(onchainId, await unseal(deps.key, s.utr), (await unseal(deps.key, s.salt)) as Hex);
      if (lower(paid.args.utrHash as string) !== expected.toLowerCase()) return fail(409, "The UTR hash on-chain doesn't match the UTR entered here.");
      row = await syncRow(deps, row, tx, wallet);
      return ok({ order: await viewFor(deps, row, await roleOf(deps, row, actor)) });
    }

    // Step 1: the helper of an ACCEPTED order enters the UTR; we return the salted hash for markPaid.
    row = await syncRow(deps, row, null, "chain");
    if (row.status !== "ACCEPTED") return fail(409, `This order is ${row.status}; only an accepted order waiting for its UPI payment takes a UTR.`);
    if (row.helper !== wallet) return fail(403, "Only the helper who accepted this order can submit its UTR.");
    const utr = typeof raw.utr === "string" ? raw.utr.trim() : "";
    if (!UTR_RE.test(utr)) return fail(400, "The UTR is the 12-digit number in your UPI app's payment details.");
    const s = await loadSecrets(deps, row.id);
    if (!s) return fail(410, "This order's details were deleted.");
    await deps.db.prepare("UPDATE street_order_secrets SET utr = ?2 WHERE order_id = ?1").bind(row.id, await seal(deps.key, utr)).run();
    const utrHash = utrHashOf(onchainId, utr, (await unseal(deps.key, s.salt)) as Hex);
    await addEvent(deps, row.id, { kind: "UTR_PREPARED", actor: wallet, detail: `utrHash ${utrHash}` });
    return ok({ utrHash, upiDeadline: row.upi_deadline });
  });
}

/**
 * POST /orders/:id/verify-settlement {txHash}: a confirm / finalize (auto-release) / arbiter resolve transaction that
 * completed the order. Moves it to SETTLED and reports it to Stripe (once, whatever how often this is called).
 */
export async function verifySettlement(deps: StreetDeps, actor: Actor, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    const txHash = txArg(raw.txHash);
    if (!txHash) return fail(400, "txHash must be the settlement transaction hash.");
    let row = await loadRow(deps, id);
    if (!row) return fail(404, "Order not found.");
    if (!row.onchain_id) return fail(409, `This order is ${row.status}; it hasn't been locked on-chain.`);
    if (!onThisContract(deps, row)) return fail(409, OLD_CONTRACT);
    if (row.status === "SETTLED" && row.settle_tx === txHash) {
      return ok({ order: await viewFor(deps, row, await roleOf(deps, row, actor)), already: true });
    }
    if (row.status === "SETTLED" && row.settle_tx) return fail(409, "This order was settled by another transaction.");
    if (!reachable(row.status, "SETTLED")) return fail(409, `This order is ${row.status}; it can't settle.`);
    const tx = await deps.chain.getTx(txHash);
    if (!tx) return fail(404, "That transaction isn't on BNB Smart Chain yet. Try again in a few seconds.");
    if (!tx.ok) return fail(400, "That transaction failed on-chain.");
    const completed = logOf(tx, "OrderCompleted", BigInt(row.onchain_id));
    if (!completed) return fail(400, "That transaction didn't complete this order.");
    if (row.status === "SETTLED") {
      // Settled by the cron before anyone reported the transaction: fill it in, then report to Stripe.
      await updateFields(deps, row.id, { settle_tx: tx.hash, settle_block_time: tx.blockTime, settled_by: COMPLETED_BY[Number(completed.args.by)] ?? null });
      await syncLedger(deps, row.id, "payment");
      row = (await loadRow(deps, row.id)) as OrderRow;
      return ok({ order: await viewFor(deps, row, await roleOf(deps, row, actor)) });
    }
    row = await syncRow(deps, row, tx, lower(actor?.wallet) ?? lower(tx.from));
    return ok({ order: await viewFor(deps, row, await roleOf(deps, row, actor)) });
  });
}

/**
 * POST /orders/:id/sync {txHash?}: after cancel, expire, accept, lapse, dispute, finalize, resolve or resolveTimeout.
 * Reads the on-chain order and applies it; a txHash (which must touch this order) adds its hash and time.
 */
export async function syncFromChain(deps: StreetDeps, actor: Actor, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  return wrap(async () => {
    if (!deps.chain) return fail(409, `${NEEDS_CONTRACT}. It isn't deployed here yet.`);
    let row = await loadRow(deps, id);
    if (!row) return fail(404, "Order not found.");
    if (!row.onchain_id) return fail(409, `This order is ${row.status}; it isn't on-chain yet.`);
    if (!onThisContract(deps, row)) return fail(409, OLD_CONTRACT);
    let hint: CheckoutTx | null = null;
    if (raw.txHash !== undefined) {
      const txHash = txArg(raw.txHash);
      if (!txHash) return fail(400, "txHash must be a transaction hash.");
      hint = await deps.chain.getTx(txHash);
      if (!hint) return fail(404, "That transaction isn't on BNB Smart Chain yet. Try again in a few seconds.");
      const onchainId = BigInt(row.onchain_id);
      if (!hint.ok || !hint.logs.some((l) => l.args.id === onchainId)) return fail(400, "That transaction didn't change this order.");
    }
    row = await syncRow(deps, row, hint, lower(actor?.wallet) ?? (hint ? lower(hint.from) : "chain"));
    const role = await roleOf(deps, row, actor);
    if (role === "public" && row.status !== "LOCKED") return ok({ order: { id: row.id, status: row.status } });
    return ok({ order: await viewFor(deps, row, role) });
  });
}

/** GET /orders/:id: the order as this wallet sees it (catching up with the chain at most every 10 s). */
export async function getOrderView(deps: StreetDeps, actor: Actor, id: string): Promise<ApiResult> {
  return wrap(async () => {
    let row = await loadRow(deps, id);
    if (!row) return fail(404, "Order not found.");
    if (deps.chain && row.onchain_id && !TERMINAL.has(row.status) && deps.now() - row.synced_at > 10_000) {
      try {
        row = await syncRow(deps, row, null, "chain");
      } catch (e) {
        if (e instanceof StreetConflict) throw e;
        console.warn("[street/sync]", (e as Error).message);
      }
    }
    const role = await roleOf(deps, row, actor);
    if (role === "public" && row.status !== "LOCKED") return fail(404, "Order not found.");
    return ok({ order: await viewFor(deps, row, role) });
  });
}

/** GET /orders/:id/evidence: for the traveler, the matched helper and the arbiter. Masked UTR, timeline, vendor answer. */
export async function evidence(deps: StreetDeps, actor: Actor, id: string): Promise<ApiResult> {
  const row = await loadRow(deps, id);
  if (!row) return fail(404, "Order not found.");
  const role = await roleOf(deps, row, actor);
  if (role === "public") return fail(403, "Only the traveler, the helper and the arbiter see this order's evidence.");
  const s = await loadSecrets(deps, row.id);
  const { results: timeline } = await deps.db
    .prepare("SELECT kind, from_status AS fromStatus, to_status AS toStatus, tx_hash AS txHash, actor, detail, at FROM street_order_events WHERE order_id = ?1 ORDER BY id")
    .bind(row.id)
    .all<Record<string, unknown>>();
  const helper = row.helper && deps.chain ? await deps.chain.helperStats(row.helper).catch(() => null) : null;
  return ok({
    order: await viewFor(deps, row, role),
    utrMasked: s?.utr ? `••••••••${(await unseal(deps.key, s.utr)).slice(-4)}` : null,
    vendor: s ? { answer: s.vendor_confirmed_state, at: s.vendor_confirmed_at } : null,
    helperRecord: helper,
    timeline,
  });
}

/** GET /arbiter/disputes: DISPUTED orders, for the PulseCheckout arbiter wallet only. */
export async function listDisputes(deps: StreetDeps, actor: Actor): Promise<ApiResult> {
  const wallet = lower(actor?.wallet);
  if (!wallet) return fail(401, "Sign in with the arbiter wallet.");
  if (!(await isArbiter(deps, wallet).catch(() => false))) return fail(403, "Only the PulseCheckout arbiter sees disputes.");
  const { results } = await deps.db.prepare("SELECT * FROM street_orders WHERE status = 'DISPUTED' ORDER BY updated_at DESC LIMIT 50").all<OrderRow>();
  return ok({ orders: await Promise.all(results.map((r) => viewFor(deps, r, "arbiter"))) });
}

/** GET /mine: this wallet's street orders, as traveler or helper (for /orders). */
export async function myStreetOrders(deps: StreetDeps, actor: Actor): Promise<ApiResult> {
  const wallet = lower(actor?.wallet);
  if (!wallet) return ok({ orders: [] });
  const { results } = await deps.db
    .prepare("SELECT * FROM street_orders WHERE (traveler = ?1 OR helper = ?1) AND status NOT IN ('DRAFT', 'EXPIRED') ORDER BY created_at DESC LIMIT 50")
    .bind(wallet)
    .all<OrderRow>();
  return ok({ orders: await Promise.all(results.map((r) => viewFor(deps, r, r.traveler === wallet ? "traveler" : "helper"))) });
}

/** GET /claimable?address=: payouts PulseCheckout couldn't push to this address (claim(token) withdraws them). */
export async function claimable(deps: StreetDeps, address: string): Promise<ApiResult> {
  if (!deps.chain) return ok({ needsContract: true, owed: { NATIVE: "0", USDT: "0" } });
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return fail(400, "address must be a wallet address.");
  const [n, u] = await Promise.all([deps.chain.owed(ZERO_ADDRESS, address), deps.chain.owed(deps.chain.usdt, address)]);
  return ok({ owed: { NATIVE: n.toString(), USDT: u.toString() } });
}

// ───────────────────────────── vendor (no wallet) ─────────────────────────────

async function vendorRow(deps: StreetDeps, token: string): Promise<{ row: OrderRow; s: SecretsRow } | null> {
  if (!/^[0-9a-f]{48}$/.test(token)) return null;
  const s = await deps.db.prepare("SELECT * FROM street_order_secrets WHERE vendor_confirm_token_hash = ?1").bind(await sha256Hex(`street-vendor:${token}`)).first<SecretsRow>();
  if (!s) return null;
  const row = await loadRow(deps, s.order_id);
  return row ? { row, s } : null;
}

const VENDOR_OPEN: StreetStatus[] = ["ACCEPTED", "UPI_PAID", "DISPUTED"];

/** GET /vendor-confirm/:token: just the rupee amount and whether the shop already answered. */
export async function vendorView(deps: StreetDeps, token: string): Promise<ApiResult> {
  const v = await vendorRow(deps, token);
  if (!v) return fail(404, "This confirmation link isn't valid any more.");
  return ok({ amountInrPaise: v.row.amount_inr_paise, answer: v.s.vendor_confirmed_state, open: VENDOR_OPEN.includes(v.row.status) && !v.s.vendor_confirmed_state });
}

/** POST /vendor-confirm/:token {received}: one answer per helper. Evidence for the arbiter only; it never moves money. */
export async function vendorAnswer(deps: StreetDeps, token: string, raw: Record<string, unknown>): Promise<ApiResult> {
  const v = await vendorRow(deps, token);
  if (!v) return fail(404, "This confirmation link isn't valid any more.");
  if (typeof raw.received !== "boolean") return fail(400, "Answer received: true or false.");
  if (!VENDOR_OPEN.includes(v.row.status)) return fail(409, "This order isn't waiting for a shop answer.");
  const answer = raw.received ? "RECEIVED" : "NOT_RECEIVED";
  const res = await deps.db
    .prepare("UPDATE street_order_secrets SET vendor_confirmed_state = ?2, vendor_confirmed_at = ?3 WHERE order_id = ?1 AND vendor_confirmed_state IS NULL")
    .bind(v.row.id, answer, deps.now())
    .run();
  if (!res.meta.changes) return fail(409, "The shop already answered for this payment.");
  await addEvent(deps, v.row.id, { kind: "VENDOR_ANSWERED", actor: "vendor", detail: answer });
  return ok({ answer });
}

// ───────────────────────────── Stripe ledger ─────────────────────────────

/**
 * When this server first recorded the lock and the settlement (unix seconds), from the append-only timeline. Stripe
 * refuses timestamps in the future, and a block's timestamp can be a little ahead of real time, so the reported times
 * are min(block time, time we saw it): never in the future, and the same on every retry (one idempotency key, one body).
 */
export type SeenAt = { lockedAt: number | null; settledAt: number | null };

async function seenAt(deps: StreetDeps, orderId: string): Promise<SeenAt> {
  const { results } = await deps.db
    .prepare("SELECT to_status AS s, min(at) AS at FROM street_order_events WHERE order_id = ?1 AND to_status IN ('LOCKED', 'SETTLED') GROUP BY to_status")
    .bind(orderId)
    .all<{ s: string; at: number }>();
  const sec = (s: string) => {
    const r = results.find((x) => x.s === s);
    return r ? Math.floor(r.at / 1000) : null;
  };
  return { lockedAt: sec("LOCKED"), settledAt: sec("SETTLED") };
}

const notAfter = (t: number, cap: number | null | undefined) => (cap !== null && cap !== undefined && cap < t ? cap : t);

/** POST /v1/payment_records/report_payment params for a SETTLED order. No UPI ID, no UTR, no names. */
export function streetPaymentRecordParams(row: OrderRow, paymentMethodType?: string | null, seen?: SeenAt): Record<string, unknown> {
  return {
    amount_requested: { currency: "inr", value: row.amount_inr_paise },
    initiated_at: notAfter(row.lock_block_time as number, seen?.lockedAt),
    outcome: "guaranteed",
    guaranteed: { guaranteed_at: notAfter(row.settle_block_time as number, seen?.settledAt) },
    // Stripe accepts display_name OR type (a cpmt_… Custom Payment Method Type id), never both.
    payment_method_details: { type: "custom", custom: paymentMethodType ? { type: paymentMethodType } : { display_name: STRIPE_PM_DISPLAY_NAME } },
    processor_details: { type: "custom", custom: { payment_reference: row.settle_tx } },
    metadata: {
      flow: STREET_FLOW,
      order_id: row.id,
      chain: "bsc_mainnet",
      token: COIN_OF[row.token],
      helper_fee_inr: (row.fee_inr_paise / 100).toFixed(2),
      upi_hash: row.upi_hash,
    },
  };
}

/** POST /v1/payment_records/:id/report_refund params. */
export function streetRefundParams(row: OrderRow, refundedAt: number): Record<string, unknown> {
  return {
    outcome: "refunded",
    refunded: { refunded_at: refundedAt },
    amount: { currency: "inr", value: row.amount_inr_paise },
    initiated_at: refundedAt,
    processor_details: { type: "custom", custom: { refund_reference: row.refund_tx } },
  };
}

export const ledgerKey = {
  payment: (row: OrderRow) => `street_checkout_settle_${row.id}_${row.settle_tx}`,
  refund: (row: OrderRow) => `street_checkout_refund_${row.id}_${row.refund_tx}`,
};

/** 1 min, 2, 4 … capped at 6 h. */
export function ledgerBackoffMs(attempts: number): number {
  return Math.min(6 * 3_600_000, 60_000 * 2 ** Math.max(0, attempts - 1));
}

type SyncRow = { order_id: string; kind: string; idempotency_key: string; status: string; payment_record_id: string | null; attempts: number; next_attempt_at: number; last_error: string | null; created_at: number };

/**
 * Reports a SETTLED order (kind "payment") or the refund of an already-reported one (kind "refund") to Stripe. Safe to
 * call any number of times: one stripe_ledger_sync row per (order, kind) with a fixed idempotency key, a short lease so
 * two callers don't race, and SYNCED rows are never sent again. Failures never block the on-chain settlement: the row
 * stays PENDING_RETRY and the cron retries it with exponential backoff.
 */
export async function syncLedger(deps: StreetDeps, orderId: string, kind: "payment" | "refund"): Promise<{ status: string; recordId: string | null }> {
  const row = await loadRow(deps, orderId);
  if (!row) return { status: "MISSING", recordId: null };
  const now = deps.now();
  if (kind === "payment") {
    if (row.status !== "SETTLED") return { status: "NOT_SETTLED", recordId: null };
    if (!row.settle_tx || !row.settle_block_time || !row.lock_block_time) {
      await updateFields(deps, row.id, { stripe_sync_status: "PENDING_RETRY" });
      return { status: "PENDING_RETRY", recordId: null };
    }
  } else {
    const paid = await deps.db.prepare("SELECT * FROM stripe_ledger_sync WHERE order_id = ?1 AND kind = 'payment'").bind(orderId).first<SyncRow>();
    // PulseCheckout can't refund a COMPLETED order, so this only runs if a reported payment is ever refunded.
    if (!paid || paid.status !== "SYNCED" || !paid.payment_record_id || !row.refund_tx) return { status: "NOTHING_TO_REFUND", recordId: null };
  }
  const key = kind === "payment" ? ledgerKey.payment(row) : ledgerKey.refund(row);
  await deps.db
    .prepare("INSERT OR IGNORE INTO stripe_ledger_sync (order_id, kind, idempotency_key, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'PENDING_RETRY', 0, 0, ?4, ?4)")
    .bind(orderId, kind, key, now)
    .run();
  let sync = (await deps.db.prepare("SELECT * FROM stripe_ledger_sync WHERE order_id = ?1 AND kind = ?2").bind(orderId, kind).first<SyncRow>()) as SyncRow;
  if (sync.status !== "PENDING_RETRY") return { status: sync.status, recordId: sync.payment_record_id };
  if (kind === "payment") await updateFields(deps, row.id, { stripe_sync_status: "PENDING_RETRY" });
  if (!deps.ledger) {
    await deps.db.prepare("UPDATE stripe_ledger_sync SET last_error = 'Stripe is not configured', updated_at = ?3 WHERE order_id = ?1 AND kind = ?2").bind(orderId, kind, now).run();
    return { status: "PENDING_RETRY", recordId: null };
  }
  // Lease: only one caller sends at a time; a crash mid-call is retried after 2 minutes.
  const lease = await deps.db
    .prepare("UPDATE stripe_ledger_sync SET next_attempt_at = ?3, updated_at = ?4 WHERE order_id = ?1 AND kind = ?2 AND status = 'PENDING_RETRY' AND next_attempt_at <= ?4")
    .bind(orderId, kind, now + 120_000, now)
    .run();
  if (!lease.meta.changes) return { status: "PENDING_RETRY", recordId: null };
  try {
    let recordId: string;
    if (kind === "payment") {
      recordId = (await deps.ledger.reportPayment(streetPaymentRecordParams(row, deps.paymentMethodType, await seenAt(deps, orderId)), sync.idempotency_key)).id;
    } else {
      const paid = (await deps.db.prepare("SELECT payment_record_id FROM stripe_ledger_sync WHERE order_id = ?1 AND kind = 'payment'").bind(orderId).first<{ payment_record_id: string }>()) as { payment_record_id: string };
      // refunded_at is fixed when the refund sync row is first created, so every retry sends the same body.
      recordId = (await deps.ledger.reportRefund(paid.payment_record_id, streetRefundParams(row, Math.floor(sync.created_at / 1000)), sync.idempotency_key)).id;
    }
    await deps.db
      .prepare("UPDATE stripe_ledger_sync SET status = 'SYNCED', payment_record_id = ?3, attempts = attempts + 1, last_error = NULL, updated_at = ?4 WHERE order_id = ?1 AND kind = ?2")
      .bind(orderId, kind, recordId, deps.now())
      .run();
    if (kind === "payment") await updateFields(deps, row.id, { stripe_payment_record_id: recordId, stripe_sync_status: "SYNCED" });
    await addEvent(deps, orderId, { kind: kind === "payment" ? "LEDGER_SYNCED" : "LEDGER_REFUND_SYNCED", actor: "stripe", detail: recordId });
    return { status: "SYNCED", recordId };
  } catch (e) {
    sync = (await deps.db.prepare("SELECT * FROM stripe_ledger_sync WHERE order_id = ?1 AND kind = ?2").bind(orderId, kind).first<SyncRow>()) as SyncRow;
    const attempts = sync.attempts + 1;
    const retryable = !(e instanceof LedgerError) || e.retryable;
    const status = retryable && attempts < LEDGER_MAX_ATTEMPTS ? "PENDING_RETRY" : "FAILED";
    const message = ((e as Error).message || "Stripe error").slice(0, 300);
    await deps.db
      .prepare("UPDATE stripe_ledger_sync SET status = ?3, attempts = ?4, next_attempt_at = ?5, last_error = ?6, updated_at = ?7 WHERE order_id = ?1 AND kind = ?2")
      .bind(orderId, kind, status, attempts, deps.now() + ledgerBackoffMs(attempts), message, deps.now())
      .run();
    if (kind === "payment") await updateFields(deps, row.id, { stripe_sync_status: status });
    await addEvent(deps, orderId, { kind: status === "FAILED" ? "LEDGER_FAILED" : "LEDGER_RETRY", actor: "stripe", detail: message });
    return { status, recordId: null };
  }
}

// ───────────────────────────── cron ─────────────────────────────

/** Hard-deletes every secrets row past purge_at. Returns how many orders were purged. */
export async function purgeExpiredSecrets(deps: StreetDeps): Promise<number> {
  const now = deps.now();
  const { results } = await deps.db.prepare("SELECT order_id FROM street_order_secrets WHERE purge_at IS NOT NULL AND purge_at <= ?1 LIMIT 200").bind(now).all<{ order_id: string }>();
  for (const r of results) {
    await deps.db.prepare("DELETE FROM street_order_secrets WHERE order_id = ?1 AND purge_at IS NOT NULL AND purge_at <= ?2").bind(r.order_id, now).run();
    await deps.db.prepare("UPDATE street_orders SET pii_purged_at = ?2 WHERE id = ?1").bind(r.order_id, now).run();
    await addEvent(deps, r.order_id, { kind: "PII_PURGED", actor: "cron", detail: "UPI ID, shop name, salt, UTR and vendor link deleted" });
  }
  return results.length;
}

/** Drafts nobody locked: EXPIRED an hour after the quote, secrets purged 24 h later. */
export async function expireDrafts(deps: StreetDeps): Promise<number> {
  const cutoff = nowSec(deps) - DRAFT_EXPIRE_AFTER_SEC;
  const { results } = await deps.db.prepare("SELECT * FROM street_orders WHERE status = 'DRAFT' AND quote_expires_at < ?1 LIMIT 100").bind(cutoff).all<OrderRow>();
  let n = 0;
  for (const r of results) {
    try {
      await moveTo(deps, r, "EXPIRED", {}, { actor: "cron", detail: "never locked" });
      await schedulePurge(deps, r.id, DRAFT_PURGE_AFTER_MS);
      n++;
    } catch (e) {
      if (!(e instanceof StreetConflict)) throw e;
    }
  }
  return n;
}

/** Catches active orders up with the chain (someone may have acted without telling the API). */
export async function syncActiveOrders(deps: StreetDeps, limit = 8): Promise<number> {
  if (!deps.chain) return 0;
  const { results } = await deps.db
    .prepare(
      `SELECT * FROM street_orders WHERE status IN (${ACTIVE.map((s) => `'${s}'`).join(", ")}) AND onchain_id IS NOT NULL AND synced_at < ?1 AND chain_id = ?3 AND checkout = ?4 ORDER BY synced_at LIMIT ?2`,
    )
    .bind(deps.now() - 30_000, limit, deps.chainId, deps.chain.address.toLowerCase())
    .all<OrderRow>();
  let n = 0;
  for (const r of results) {
    try {
      await syncRow(deps, r, null, "cron");
      n++;
    } catch (e) {
      console.warn("[street/cron-sync]", r.id, (e as Error).message);
    }
  }
  return n;
}

/** Retries due PENDING_RETRY ledger rows, and picks up SETTLED orders whose first report never started. */
export async function retryLedger(deps: StreetDeps, limit = 10): Promise<number> {
  if (!deps.ledger) return 0;
  const now = deps.now();
  const { results: due } = await deps.db
    .prepare("SELECT order_id, kind FROM stripe_ledger_sync WHERE status = 'PENDING_RETRY' AND next_attempt_at <= ?1 ORDER BY next_attempt_at LIMIT ?2")
    .bind(now, limit)
    .all<{ order_id: string; kind: "payment" | "refund" }>();
  const { results: fresh } = await deps.db
    .prepare("SELECT id FROM street_orders WHERE status = 'SETTLED' AND stripe_sync_status IN ('NOT_STARTED', 'PENDING_RETRY') AND id NOT IN (SELECT order_id FROM stripe_ledger_sync WHERE kind = 'payment') LIMIT ?1")
    .bind(limit)
    .all<{ id: string }>();
  let n = 0;
  for (const r of [...due, ...fresh.map((f) => ({ order_id: f.id, kind: "payment" as const }))]) {
    if (r.kind === "payment") {
      const row = await loadRow(deps, r.order_id);
      // A settlement found without its transaction: look it up again before reporting.
      if (row && row.status === "SETTLED" && !row.settle_tx && deps.chain && row.onchain_id && onThisContract(deps, row)) {
        const ev = await deps.chain.findEvent("OrderCompleted", BigInt(row.onchain_id), row.paid_block !== null ? BigInt(row.paid_block) : null).catch(() => null);
        if (ev) await updateFields(deps, row.id, { settle_tx: ev.txHash, settle_block_time: ev.blockTime, settled_by: COMPLETED_BY[Number(ev.args.by)] ?? null });
      }
    }
    await syncLedger(deps, r.order_id, r.kind);
    n++;
  }
  return n;
}

export async function streetCron(deps: StreetDeps): Promise<Record<string, number | string>> {
  const out: Record<string, number | string> = {};
  const step = async (name: string, fn: () => Promise<number>) => {
    try {
      out[name] = await fn();
    } catch (e) {
      out[name] = `error: ${(e as Error).message}`;
    }
  };
  await step("purged", () => purgeExpiredSecrets(deps));
  await step("expired", () => expireDrafts(deps));
  await step("synced", () => syncActiveOrders(deps));
  await step("ledger", () => retryLedger(deps));
  return out;
}
