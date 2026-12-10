import { invoiceForLink, meterSettledPayment, settleInvoiceFromLink } from "./billing-seller.server";
import { erc20Abi, getAddress, isAddress, parseEventLogs, zeroAddress, type Address, type Hex } from "viem";
import { agentPayHubAbi } from "./abi";
import { agentIdAbi } from "./agent-id-abi";
import { db } from "./bindings.server";
import { getPublicClient, resolveOptedIn } from "./chain.server";
import { coinForAddress } from "./coins";
import type { AppConfig } from "./config-types";
import { fiatMinorToUsdE8, fiatToHex, isFiat, type Fiat } from "./fiat";
import { sameAddress, shortHash } from "./format";
import { getFxRates, getNativeUsdE8 } from "./pricing.server";
import {
  ACCEPT_WINDOW_MS,
  BUYER_NAME_MAX,
  guestCapInr,
  isClosed,
  LINK_EXPIRY_HOURS,
  LINK_NOTE_MAX,
  linkMemo,
  MAX_OPEN_LINKS,
  MIN_ESCROW_VALUE_RATIO,
  ORDER_OPEN_MS,
  parseOrderMemo,
  SPONSOR_ESCROW_HOURS,
  sponsorCommitment,
  type CardPaymentView,
  type LinkView,
  type OrderAccess,
  type OrderStatus,
  type OrderView,
} from "./shop-shared";
import { stripeEnabled, stripeMode } from "./stripe.server";
import { isValidUpiName, isValidVpa, normaliseVpa, UPI_REF_RE } from "./upi";
import { getUpiPayee } from "./upi.server";

/**
 * Payment links, Guest Checkout orders and the Sponsor Desk, stored in D1. Every money step is checked against
 * AgentPayHub on-chain: the server never trusts a client's word that something was paid, locked or released.
 */

export type ApiResult = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): ApiResult => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string): ApiResult => ({ status, body: { ok: false, error } });

const ALPHA_LOWER = "abcdefghjkmnpqrstuvwxyz23456789";
const ALPHA_UPPER = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function randomId(alphabet: string, n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return Array.from(raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()).slice(0, max).join("");
}

function chainDown(): ApiResult {
  return fail(503, "Can't reach BNB Smart Chain right now. Please try again in a moment.");
}

async function handleOf(cfg: AppConfig, address: Address): Promise<string | null> {
  if (!cfg.agentId) return null;
  try {
    const h = await getPublicClient(cfg).readContract({ address: cfg.agentId, abi: agentIdAbi, functionName: "handleOf", args: [address] });
    return h ? h.replace(/\.ai$/, "") : null;
  } catch {
    return null;
  }
}

async function isHolder(cfg: AppConfig, address: Address): Promise<boolean> {
  return getPublicClient(cfg).readContract({ address: cfg.hub as Address, abi: agentPayHubAbi, functionName: "isAgentHolder", args: [address] });
}

/** Fiat minor units → INR paise at today's FX (INR is exact). */
async function toInrPaise(fiat: Fiat, minor: bigint): Promise<bigint> {
  if (fiat === "INR") return minor;
  const fx = await getFxRates();
  return BigInt(Math.ceil((Number(minor) * fx.perUsd.INR) / fx.perUsd[fiat]));
}

// ───────────────────────────── payment links ─────────────────────────────

type LinkRow = {
  id: string;
  chain_id: number;
  owner: string;
  owner_handle: string | null;
  fiat: string;
  amount_minor: number;
  note: string;
  status: string;
  expires_at: number | null;
  created_at: number;
  paid_count: number;
  creator_sub: string | null;
};

/** Who created a link: the signed-in account (wallet addresses lower-cased, so both spellings match). */
export type Creator = { sub: string; wallet: Address | null };
export function creatorOf(s: { provider: string; sub: string; address: string | null }): Creator {
  const wallet = s.provider === "wallet" && s.address && isAddress(s.address) ? getAddress(s.address) : null;
  return { sub: wallet ? `wallet:${wallet.toLowerCase()}` : s.sub, wallet };
}

function linkOpen(l: LinkRow, now = Date.now()): boolean {
  return l.status === "open" && (l.expires_at === null || l.expires_at > now);
}

async function loadLink(id: string): Promise<LinkRow | null> {
  return db().prepare("SELECT * FROM pay_links WHERE id = ?1").bind(id).first<LinkRow>();
}

async function linkView(cfg: AppConfig, l: LinkRow, withExtras: boolean): Promise<LinkView> {
  const fiat = l.fiat as Fiat;
  let upi: LinkView["upi"] = null;
  let guestCheckout: LinkView["guestCheckout"] = null;
  if (withExtras) {
    const payee = await getUpiPayee(cfg.chainId, l.owner).catch(() => null);
    upi = payee ? { vpa: payee.vpa, name: payee.name } : null;
    if (cfg.hub && linkOpen(l)) {
      const paise = await toInrPaise(fiat, BigInt(l.amount_minor)).catch(() => null);
      const cap = guestCapInr();
      if (paise !== null && paise <= BigInt(cap) * 100n) guestCheckout = { amountInrPaise: paise.toString(), capInr: cap };
    }
  }
  return {
    id: l.id,
    owner: getAddress(l.owner),
    ownerHandle: l.owner_handle,
    fiat,
    amountMinor: String(l.amount_minor),
    note: l.note,
    status: linkOpen(l) ? "open" : "closed",
    expiresAt: l.expires_at,
    createdAt: l.created_at,
    paidCount: l.paid_count,
    upi,
    guestCheckout,
    card: stripeEnabled(),
    cardMode: stripeMode(),
    invoice: withExtras && stripeEnabled() ? await invoiceForLink(l.id).catch(() => null) : null,
  };
}

/**
 * POST /api/links {to, fiat, amountMinor, note, expiresInHours} by any signed-in user (Google, GitHub or wallet).
 * `to` is the .ai name (or address) that gets paid; it must have turned on payments. Money can only ever go to that
 * name on-chain, like a UPI QR code anyone can make for a UPI ID. A wallet sign-in defaults `to` to itself.
 */
export async function createLink(cfg: AppConfig, creator: Creator, raw: Record<string, unknown>): Promise<ApiResult> {
  const fiat = raw.fiat;
  if (!isFiat(fiat)) return fail(400, "Pick ₹, $ or €.");
  const minor = typeof raw.amountMinor === "string" && /^\d{1,12}$/.test(raw.amountMinor) ? BigInt(raw.amountMinor) : null;
  if (!minor || minor < 100n) return fail(400, "Enter an amount of at least 1.");
  if (minor > 10_000_000n) return fail(400, "That's more than a payment link can ask for.");
  const note = cleanText(raw.note, LINK_NOTE_MAX);
  const hours = Number(raw.expiresInHours ?? 0);
  if (!(LINK_EXPIRY_HOURS as readonly number[]).includes(hours)) return fail(400, "Pick an expiry from the list.");
  const to = typeof raw.to === "string" && raw.to.trim() ? raw.to.trim() : (creator.wallet ?? "");
  if (!to) return fail(400, "Enter the .ai name that gets paid, like yourname.ai.");

  let profile: { address: Address; handle: string | null } | null;
  if (cfg.hub) {
    try {
      profile = await resolveOptedIn(cfg, to);
    } catch {
      return chainDown();
    }
    if (!profile) return fail(404, `${to} hasn't turned on payments. Activate the profile first (Profile page, or ask your agent).`);
  } else {
    // Before the hub is on-chain a link pays a wallet address directly (wallet transfer, card via Stripe, or UPI).
    // The .ai name is shown when the address holds an Agent ID; it is never required.
    if (!isAddress(to) || to.toLowerCase() === zeroAddress) return fail(400, "Enter the 0x wallet address that gets paid (.ai names work once the AgentPayHub contract is live).");
    const address = getAddress(to);
    profile = { address, handle: await handleOf(cfg, address) };
  }
  const open = await db()
    .prepare("SELECT count(*) AS n FROM pay_links WHERE creator_sub = ?1 AND status = 'open'")
    .bind(creator.sub)
    .first<{ n: number }>();
  if ((open?.n ?? 0) >= MAX_OPEN_LINKS) return fail(409, `You have ${MAX_OPEN_LINKS} open links. Close some first.`);

  const now = Date.now();
  const id = randomId(ALPHA_LOWER, 10);
  await db()
    .prepare(
      "INSERT INTO pay_links (id, chain_id, owner, owner_handle, fiat, amount_minor, note, status, expires_at, created_at, creator_sub) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, ?9, ?10)",
    )
    .bind(id, cfg.chainId, profile.address.toLowerCase(), profile.handle, fiat, Number(minor), note, hours ? now + hours * 3_600_000 : null, now, creator.sub)
    .run();
  const row = (await loadLink(id)) as LinkRow;
  return ok({ link: await linkView(cfg, row, false) });
}

/** GET /api/links/:id → the public link, with the owner's UPI ID (if opted in) and Guest Checkout availability. */
export async function getLink(cfg: AppConfig, id: string): Promise<ApiResult> {
  const l = await loadLink(id);
  if (!l || l.chain_id !== cfg.chainId) return fail(404, "This payment link doesn't exist.");
  return ok({ link: await linkView(cfg, l, true) });
}

export async function closeLink(cfg: AppConfig, creator: Creator, id: string): Promise<ApiResult> {
  const res = await db().prepare("UPDATE pay_links SET status = 'closed' WHERE id = ?1 AND creator_sub = ?2").bind(id, creator.sub).run();
  if (!res.meta.changes) return fail(404, "Not your link.");
  return getLink(cfg, id);
}

/**
 * POST /api/links/:id/paid {txHash} → counts a wallet payment once it is verified on-chain: a PaymentSent from the hub
 * to the link's owner with the link's fiat label and amount. Idempotent per transaction.
 */
export async function recordLinkPayment(cfg: AppConfig, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  const l = await loadLink(id);
  if (!l) return fail(404, "This payment link doesn't exist.");
  const txHash = typeof raw.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.txHash) ? (raw.txHash as Hex) : null;
  if (!txHash) return fail(400, "txHash must be the payment's transaction hash.");
  const client = getPublicClient(cfg);
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: txHash });
  } catch {
    return fail(404, `Transaction ${shortHash(txHash)} isn't on BNB Smart Chain yet.`);
  }
  if (receipt.status !== "success") return fail(400, "That transaction failed on-chain.");
  const hub = cfg.hub;
  const sent = hub
    ? parseEventLogs({ abi: agentPayHubAbi, eventName: "PaymentSent", logs: receipt.logs.filter((x) => sameAddress(x.address, hub)) }).find(
        (e) =>
          sameAddress(e.args.recipient, l.owner) &&
          e.args.fiatCurrency.toLowerCase() === fiatToHex(l.fiat as Fiat).toLowerCase() &&
          e.args.fiatAmountMinor === BigInt(l.amount_minor),
      )
    : undefined;
  let payer: string | null = sent ? sent.args.payer : null;
  if (!payer) payer = await directTransferPayer(cfg, txHash, receipt, l.owner, l.created_at);
  if (!payer) return fail(400, "That transaction isn't a payment of this link.");
  const ins = await db()
    .prepare("INSERT OR IGNORE INTO link_payments (tx_hash, link_id, payer, at) VALUES (?1, ?2, ?3, ?4)")
    .bind(txHash.toLowerCase(), id, payer.toLowerCase(), Date.now())
    .run();
  if (ins.meta.changes) {
    await db().prepare("UPDATE pay_links SET paid_count = paid_count + 1 WHERE id = ?1").bind(id).run();
    // Stripe Billing: meter the settled payment for the seller's Pulse Pro plan, and if this link pays a Stripe
    // invoice, mark that invoice paid out of band with the transaction noted on it.
    await meterSettledPayment(id, txHash.toLowerCase());
    await settleInvoiceFromLink(id, txHash.toLowerCase());
  }
  return getLink(cfg, id);
}

/**
 * A direct wallet payment of a link (a wallet without an Agent ID can't use the hub): a plain BNB transfer to the link
 * owner, or a USDT Transfer to them, mined after the link was created. Returns the payer, or null.
 */
async function directTransferPayer(
  cfg: AppConfig,
  txHash: Hex,
  receipt: Awaited<ReturnType<ReturnType<typeof getPublicClient>["getTransactionReceipt"]>>,
  owner: string,
  createdAtMs: number,
): Promise<string | null> {
  const client = getPublicClient(cfg);
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (Number(block.timestamp) * 1000 < createdAtMs - 60_000) return null;
  const tx = await client.getTransaction({ hash: txHash });
  if (tx.to && sameAddress(tx.to, owner) && tx.value > 0n) return tx.from;
  const usdt = cfg.usdt;
  if (!usdt) return null;
  const t = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter((x) => sameAddress(x.address, usdt)) }).find(
    (e) => sameAddress(e.args.to, owner) && e.args.value > 0n,
  );
  return t ? t.args.from : null;
}

// ───────────────────────────── guest orders ─────────────────────────────

type OrderRow = {
  id: string;
  chain_id: number;
  hub: string;
  link_id: string;
  seller: string;
  seller_handle: string | null;
  fiat: string;
  amount_minor: number;
  amount_inr_paise: number;
  note: string;
  buyer_name: string;
  buyer_key_hash: string;
  status: OrderStatus;
  sponsor: string | null;
  sponsor_handle: string | null;
  sponsor_vpa: string | null;
  sponsor_upi_name: string | null;
  accepted_until: number | null;
  escrow_id: string | null;
  escrow_tx: string | null;
  escrow_token: string | null;
  escrow_amount_wei: string | null;
  escrow_deadline: number | null;
  upi_ref: string | null;
  release_tx: string | null;
  synced_at: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
};

/** Status as of now: an expired OPEN order is EXPIRED, a lapsed ACCEPTED order is OPEN again (until it expires). */
function effectiveStatus(o: OrderRow, now = Date.now()): OrderStatus {
  if (o.status === "ACCEPTED" && (o.accepted_until ?? 0) < now) return o.expires_at > now ? "OPEN" : "EXPIRED";
  if (o.status === "OPEN" && o.expires_at <= now) return "EXPIRED";
  return o.status;
}

function toView(o: OrderRow, access: OrderAccess): OrderView {
  const status = effectiveStatus(o);
  const party = access === "buyer" || access === "sponsor";
  const lapsed = status === "OPEN" && o.status === "ACCEPTED";
  return {
    id: o.id,
    access,
    status,
    linkId: o.link_id,
    seller: getAddress(o.seller),
    sellerHandle: o.seller_handle,
    fiat: o.fiat as Fiat,
    amountMinor: String(o.amount_minor),
    amountInrPaise: String(o.amount_inr_paise),
    note: o.note,
    buyerName: party || access === "seller" ? o.buyer_name || null : null,
    sponsor: lapsed || !o.sponsor ? null : getAddress(o.sponsor),
    sponsorHandle: lapsed ? null : o.sponsor_handle,
    sponsorUpi:
      !lapsed && o.sponsor_vpa && (access === "sponsor" || (access === "buyer" && o.escrow_id)) ? { vpa: o.sponsor_vpa, name: o.sponsor_upi_name ?? "" } : null,
    acceptedUntil: lapsed ? null : o.accepted_until,
    escrowId: o.escrow_id,
    escrowTx: o.escrow_tx,
    escrowToken: o.escrow_token,
    escrowAmountWei: o.escrow_amount_wei,
    escrowDeadline: o.escrow_deadline,
    upiRef: party ? o.upi_ref : null,
    upiRefLast4: o.upi_ref ? o.upi_ref.slice(-4) : null,
    releaseTx: o.release_tx,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    expiresAt: o.expires_at,
  };
}

async function loadOrder(id: string): Promise<OrderRow | null> {
  return db().prepare("SELECT * FROM guest_orders WHERE id = ?1").bind(id).first<OrderRow>();
}

async function accessOf(o: OrderRow, key: string | null, wallet: Address | null): Promise<OrderAccess> {
  if (key && (await sha256Hex(`ap-order:${o.id}:${key}`)) === o.buyer_key_hash) return "buyer";
  if (wallet && o.sponsor && sameAddress(wallet, o.sponsor) && effectiveStatus(o) !== "OPEN") return "sponsor";
  if (wallet && sameAddress(wallet, o.seller)) return "seller";
  return "public";
}

/**
 * Brings a locked order in line with its escrow on-chain (Released → COMPLETED, Refunded → REFUNDED, Cancelled →
 * CANCELLED). At most every 15 s per order.
 */
async function syncOrder(cfg: AppConfig, o: OrderRow, force = false): Promise<OrderRow> {
  if (!cfg.hub || !o.escrow_id || isClosed(o.status) || (!force && Date.now() - o.synced_at < 15_000)) return o;
  let e;
  try {
    e = await getPublicClient(cfg).readContract({ address: cfg.hub, abi: agentPayHubAbi, functionName: "getEscrow", args: [BigInt(o.escrow_id)] });
  } catch {
    return o;
  }
  const next: OrderStatus | null = e.status === 2 ? "COMPLETED" : e.status === 3 ? "REFUNDED" : e.status === 4 ? "CANCELLED" : null;
  const now = Date.now();
  if (next) {
    await db().prepare("UPDATE guest_orders SET status = ?2, synced_at = ?3, updated_at = ?3 WHERE id = ?1").bind(o.id, next, now).run();
    return { ...o, status: next, synced_at: now, updated_at: now };
  }
  await db().prepare("UPDATE guest_orders SET synced_at = ?2 WHERE id = ?1").bind(o.id, now).run();
  return { ...o, synced_at: now };
}

/** POST /api/orders {linkId, buyerName} → a new OPEN order and the buyer's private key (shown once). */
export async function createOrder(cfg: AppConfig, raw: Record<string, unknown>): Promise<ApiResult> {
  if (!cfg.hub) return fail(409, "This needs the AgentPayHub contract, which isn't deployed yet.");
  const linkId = typeof raw.linkId === "string" ? raw.linkId : "";
  const l = await loadLink(linkId);
  if (!l || !linkOpen(l)) return fail(404, "This payment link is closed or doesn't exist.");
  const paise = await toInrPaise(l.fiat as Fiat, BigInt(l.amount_minor)).catch(() => null);
  if (paise === null) return fail(503, "Can't read today's exchange rate. Please try again in a moment.");
  const cap = guestCapInr();
  if (paise > BigInt(cap) * 100n) return fail(400, `Paying without a wallet is limited to ₹${cap.toLocaleString("en-IN")} per order.`);
  const now = Date.now();
  const id = `G${randomId(ALPHA_UPPER, 7)}`;
  const key = randomId(ALPHA_LOWER, 24);
  await db()
    .prepare(
      `INSERT INTO guest_orders (id, chain_id, hub, link_id, seller, seller_handle, fiat, amount_minor, amount_inr_paise, note, buyer_name,
        buyer_key_hash, status, created_at, updated_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'OPEN', ?13, ?13, ?14)`,
    )
    .bind(id, cfg.chainId, cfg.hub.toLowerCase(), l.id, l.owner, l.owner_handle, l.fiat, l.amount_minor, Number(paise), l.note, cleanText(raw.buyerName, BUYER_NAME_MAX), await sha256Hex(`ap-order:${id}:${key}`), now, now + ORDER_OPEN_MS)
    .run();
  const o = (await loadOrder(id)) as OrderRow;
  return ok({ order: toView(o, "buyer"), key });
}

/** GET /api/orders/:id (buyer key in x-order-key, or a signed-in sponsor/seller wallet) → the order as that party sees it. */
export async function getOrder(cfg: AppConfig, id: string, key: string | null, wallet: Address | null): Promise<ApiResult> {
  let o = await loadOrder(id);
  if (!o || o.chain_id !== cfg.chainId) return fail(404, "Order not found.");
  o = await syncOrder(cfg, o);
  return ok({ order: toView(o, await accessOf(o, key, wallet)) });
}

/** POST /api/orders/:id/cancel (buyer) → OPEN or ACCEPTED (not yet locked) → CANCELLED. */
export async function cancelOrder(cfg: AppConfig, id: string, key: string | null): Promise<ApiResult> {
  const o = await loadOrder(id);
  if (!o) return fail(404, "Order not found.");
  if ((await accessOf(o, key, null)) !== "buyer") return fail(403, "Only the guest who placed this order can cancel it.");
  const res = await db()
    .prepare("UPDATE guest_orders SET status = 'CANCELLED', updated_at = ?2 WHERE id = ?1 AND status IN ('OPEN', 'ACCEPTED') AND escrow_id IS NULL")
    .bind(id, Date.now())
    .run();
  if (!res.meta.changes) return fail(409, "The sponsor already locked the escrow, so this order can't be cancelled here. If you don't pay, the sponsor gets the escrow back.");
  return getOrder(cfg, id, key, null);
}

/** POST /api/orders/:id/mark-paid {upiRef} (buyer) → ESCROW_LOCKED → PAYMENT_REPORTED. */
export async function markPaid(cfg: AppConfig, id: string, key: string | null, raw: Record<string, unknown>): Promise<ApiResult> {
  const o = await loadOrder(id);
  if (!o) return fail(404, "Order not found.");
  if ((await accessOf(o, key, null)) !== "buyer") return fail(403, "Only the guest who placed this order can report the payment.");
  const ref = typeof raw.upiRef === "string" ? raw.upiRef.trim() : "";
  if (!UPI_REF_RE.test(ref)) return fail(400, "Enter the UPI reference (UTR) from your UPI app: 6 to 35 letters or digits.");
  const res = await db()
    .prepare("UPDATE guest_orders SET status = 'PAYMENT_REPORTED', upi_ref = ?2, updated_at = ?3 WHERE id = ?1 AND status IN ('ESCROW_LOCKED', 'PAYMENT_REPORTED')")
    .bind(id, ref, Date.now())
    .run();
  if (!res.meta.changes) return fail(409, "Wait until the sponsor has locked the escrow, then pay and send the reference.");
  return getOrder(cfg, id, key, null);
}

// ───────────────────────────── sponsor desk ─────────────────────────────

/**
 * GET /api/sponsor/desk[?sponsor=0x…] → orders waiting for a sponsor, plus that sponsor's own orders (public view:
 * escrows are public on-chain anyway; the guest's UPI reference shows only its last 4 characters).
 */
export async function listDesk(cfg: AppConfig, sponsor: Address | null): Promise<ApiResult> {
  const now = Date.now();
  const open = await db()
    .prepare(
      `SELECT * FROM guest_orders WHERE chain_id = ?1 AND ((status = 'OPEN' AND expires_at > ?2) OR (status = 'ACCEPTED' AND accepted_until < ?2 AND expires_at > ?2))
       ORDER BY created_at ASC LIMIT 50`,
    )
    .bind(cfg.chainId, now)
    .all<OrderRow>();
  const mine = sponsor
    ? (await db().prepare("SELECT * FROM guest_orders WHERE chain_id = ?1 AND sponsor = ?2 ORDER BY updated_at DESC LIMIT 50").bind(cfg.chainId, sponsor.toLowerCase()).all<OrderRow>()).results
    : [];
  const synced = await Promise.all(mine.map((o) => syncOrder(cfg, o)));
  return ok({
    open: open.results.filter((o) => !sponsor || !sameAddress(o.seller, sponsor)).map((o) => toView(o, "public")),
    mine: synced.filter((o) => effectiveStatus(o) !== "OPEN").map((o) => toView(o, "public")),
  });
}

/**
 * POST /api/orders/:id/accept (signed in with a browser wallet that holds an Agent ID) → reserves the order for 15
 * minutes so two sponsors don't lock the same order. Optional: agents lock directly and report the escrow.
 */
export async function acceptOrder(cfg: AppConfig, id: string, wallet: Address): Promise<ApiResult> {
  if (!cfg.hub) return fail(409, "This needs the AgentPayHub contract, which isn't deployed yet.");
  const holder = await isHolder(cfg, wallet).catch(() => null);
  if (holder === null) return chainDown();
  if (!holder) return fail(403, "Only verified Agent ID holders can sponsor orders.");
  const o = await loadOrder(id);
  if (!o) return fail(404, "Order not found.");
  if (sameAddress(o.seller, wallet)) return fail(409, "You can't sponsor an order that pays you.");
  const now = Date.now();
  const res = await db()
    .prepare(
      `UPDATE guest_orders SET status = 'ACCEPTED', sponsor = ?2, sponsor_handle = ?3, accepted_until = ?4, updated_at = ?5
       WHERE id = ?1 AND expires_at > ?5 AND (status = 'OPEN' OR (status = 'ACCEPTED' AND (accepted_until < ?5 OR sponsor = ?2)))`,
    )
    .bind(id, wallet.toLowerCase(), await handleOf(cfg, wallet), now + ACCEPT_WINDOW_MS, now)
    .run();
  if (!res.meta.changes) return fail(409, "Another sponsor took this order, or it expired.");
  return getOrder(cfg, id, null, wallet);
}

/** POST /api/orders/:id/unaccept (the reserving wallet) → back to the desk, before the escrow is locked. */
export async function unacceptOrder(cfg: AppConfig, id: string, wallet: Address): Promise<ApiResult> {
  await db()
    .prepare("UPDATE guest_orders SET status = 'OPEN', sponsor = NULL, sponsor_handle = NULL, accepted_until = NULL, updated_at = ?3 WHERE id = ?1 AND status = 'ACCEPTED' AND sponsor = ?2 AND escrow_id IS NULL")
    .bind(id, wallet.toLowerCase(), Date.now())
    .run();
  return getOrder(cfg, id, null, wallet);
}

/**
 * POST /api/orders/:id/bind-escrow {txHash, vpa, upiName}. No sign-in: the escrow itself is the proof. Checks on-chain:
 * the transaction created an escrow whose memo is "ORDER:<id>:<commitment>" and the commitment matches this UPI ID
 * (only the escrow's creator could have written it), the escrow is Open, pays the seller, carries the order's fiat
 * label, holds BNB or USDT worth at least 97 % of the order today, and has at least 1 hour left. The sponsor is the
 * escrow's payer. Only then is the order ESCROW_LOCKED and the guest shown the UPI ID.
 */
export async function bindEscrow(cfg: AppConfig, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  if (!cfg.hub) return fail(409, "This needs the AgentPayHub contract, which isn't deployed yet.");
  const txHash = typeof raw.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.txHash.trim()) ? (raw.txHash.trim() as Hex) : null;
  const vpa = typeof raw.vpa === "string" && isValidVpa(raw.vpa) ? normaliseVpa(raw.vpa) : null;
  const upiName = typeof raw.upiName === "string" && isValidUpiName(raw.upiName) ? raw.upiName.trim() : null;
  if (!txHash) return fail(400, "txHash must be the createEscrow transaction hash.");
  if (!vpa || !upiName) return fail(400, "Give the UPI ID and name the guest should pay (the same UPI ID used for the escrow memo).");
  const o = await loadOrder(id);
  if (!o) return fail(404, "Order not found.");

  const client = getPublicClient(cfg);
  const hub = cfg.hub;
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: txHash });
  } catch {
    return fail(404, `Transaction ${shortHash(txHash)} isn't on BNB Smart Chain yet. Try again in a few seconds.`);
  }
  const created = parseEventLogs({ abi: agentPayHubAbi, eventName: "EscrowCreated", logs: receipt.logs.filter((x) => sameAddress(x.address, hub)) }).find(
    (x) => parseOrderMemo(x.args.memo)?.orderId === id,
  );
  if (receipt.status !== "success" || !created) return fail(400, `Transaction ${shortHash(txHash)} didn't create an escrow tagged "ORDER:${id}:…".`);
  const escrowId = created.args.id;
  const tag = `Escrow #${escrowId}`;
  if (parseOrderMemo(created.args.memo)?.commitment !== (await sponsorCommitment(id, vpa))) {
    return fail(403, `${tag} was locked for a different UPI ID. Use exactly the UPI ID you put in the escrow memo.`);
  }
  if (o.escrow_id) {
    if (o.escrow_id === escrowId.toString()) return getOrder(cfg, id, null, null);
    return fail(409, "Another sponsor locked this order first. Your escrow comes back to you after its deadline, or sooner if the seller cancels it.");
  }
  const now = Date.now();
  if (o.status === "CANCELLED") return fail(409, "The guest cancelled this order. Your escrow comes back after its deadline, or sooner if the seller cancels it.");

  let e;
  try {
    e = await client.readContract({ address: hub, abi: agentPayHubAbi, functionName: "getEscrow", args: [escrowId] });
  } catch {
    return chainDown();
  }
  const sponsor = getAddress(e.payer);
  if (o.status === "ACCEPTED" && (o.accepted_until ?? 0) > now && o.sponsor && !sameAddress(o.sponsor, sponsor)) {
    return fail(409, "Another sponsor reserved this order. Your escrow comes back to you after its deadline, or sooner if the seller cancels it.");
  }
  if (e.status !== 1) return fail(400, `${tag} is not open on-chain.`);
  if (!sameAddress(e.payee, o.seller)) return fail(400, `${tag} doesn't pay this order's seller.`);
  if (e.fiatCurrency.toLowerCase() !== fiatToHex(o.fiat as Fiat).toLowerCase() || e.fiatAmountMinor !== BigInt(o.amount_minor)) {
    return fail(400, `${tag} carries a different amount label than this order.`);
  }
  if (Number(e.deadline) * 1000 < now + 3_600_000) return fail(400, `${tag} ends in less than an hour.`);

  // Value check: the seller must get (about) what they asked for.
  const coin = coinForAddress(cfg.tokens, e.token);
  if (coin !== "NATIVE" && coin !== "USDT") return fail(400, `${tag} locks a coin this app doesn't settle.`);
  try {
    const fx = await getFxRates();
    const wantUsdE8 = fiatMinorToUsdE8(BigInt(o.amount_minor), fx.perUsd[o.fiat as Fiat]);
    const priceE8 = coin === "USDT" ? 100_000_000n : (await getNativeUsdE8(cfg)).usdE8;
    const haveUsdE8 = (e.amount * priceE8) / 10n ** 18n;
    if (haveUsdE8 * 100n < wantUsdE8 * BigInt(Math.round(MIN_ESCROW_VALUE_RATIO * 100))) {
      return fail(400, `${tag} holds less than this order is worth at today's price.`);
    }
  } catch {
    return fail(503, "Can't read today's prices. Please try again in a moment.");
  }

  // A sponsor who locked within 10 minutes after the order's 30-minute window still counts.
  const res = await db()
    .prepare(
      `UPDATE guest_orders SET status = 'ESCROW_LOCKED', sponsor = ?2, sponsor_handle = ?3, sponsor_vpa = ?4, sponsor_upi_name = ?5, escrow_id = ?6,
       escrow_tx = ?7, escrow_token = ?8, escrow_amount_wei = ?9, escrow_deadline = ?10, synced_at = ?11, updated_at = ?11
       WHERE id = ?1 AND escrow_id IS NULL AND status IN ('OPEN', 'ACCEPTED', 'EXPIRED') AND expires_at > ?12`,
    )
    .bind(id, sponsor.toLowerCase(), await handleOf(cfg, sponsor), vpa, upiName, escrowId.toString(), txHash, e.token.toLowerCase(), e.amount.toString(), Number(e.deadline), now, now - 10 * 60_000)
    .run()
    .catch((err: unknown) => {
      if (/UNIQUE/i.test(String(err))) return null;
      throw err;
    });
  if (!res) return fail(409, `${tag} is already bound to another order.`);
  if (!res.meta.changes) return fail(409, "This order expired or was taken before the escrow was reported. Your escrow comes back to you after its deadline.");
  // The caller is not authenticated (the escrow is the proof), so it gets the public view.
  return getOrder(cfg, id, null, null);
}

/** POST /api/orders/:id/confirm-release {txHash}. No sign-in: completes the order once EscrowReleased is on-chain. */
export async function confirmRelease(cfg: AppConfig, id: string, raw: Record<string, unknown>): Promise<ApiResult> {
  if (!cfg.hub) return fail(409, "This needs the AgentPayHub contract, which isn't deployed yet.");
  const txHash = typeof raw.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.txHash.trim()) ? (raw.txHash.trim() as Hex) : null;
  if (!txHash) return fail(400, "txHash must be the release transaction hash.");
  const o = await loadOrder(id);
  if (!o || !o.escrow_id) return fail(404, "Order not found.");
  let receipt;
  try {
    receipt = await getPublicClient(cfg).getTransactionReceipt({ hash: txHash });
  } catch {
    return fail(404, `Transaction ${shortHash(txHash)} isn't on BNB Smart Chain yet.`);
  }
  const hub = cfg.hub;
  const released = parseEventLogs({ abi: agentPayHubAbi, eventName: "EscrowReleased", logs: receipt.logs.filter((x) => sameAddress(x.address, hub)) }).find(
    (x) => x.args.id === BigInt(o.escrow_id as string),
  );
  if (receipt.status !== "success" || !released) return fail(400, `That transaction didn't release escrow #${o.escrow_id}.`);
  const now = Date.now();
  await db().prepare("UPDATE guest_orders SET status = 'COMPLETED', release_tx = ?2, synced_at = ?3, updated_at = ?3 WHERE id = ?1").bind(id, txHash, now).run();
  return getOrder(cfg, id, null, null);
}

/** POST /api/orders/:id/sync → re-reads the escrow on-chain now (after a refund or a cancel by the seller). */
export async function syncNow(cfg: AppConfig, id: string, key: string | null, wallet: Address | null): Promise<ApiResult> {
  const o = await loadOrder(id);
  if (!o) return fail(404, "Order not found.");
  const synced = await syncOrder(cfg, o, true);
  return ok({ order: toView(synced, await accessOf(synced, key, wallet)) });
}

// ───────────────────────────── "Orders" page ─────────────────────────────

/** GET /api/links/mine → the payment links you created and the guest orders made through them. */
export async function myLinks(cfg: AppConfig, creator: Creator): Promise<ApiResult> {
  const links = await db().prepare("SELECT * FROM pay_links WHERE chain_id = ?1 AND creator_sub = ?2 ORDER BY created_at DESC LIMIT 100").bind(cfg.chainId, creator.sub).all<LinkRow>();
  const ids = links.results.map((l) => l.id);
  const orders = ids.length
    ? await db()
        .prepare(`SELECT * FROM guest_orders WHERE link_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) ORDER BY created_at DESC LIMIT 100`)
        .bind(...ids)
        .all<OrderRow>()
    : { results: [] as OrderRow[] };
  const cards = ids.length
    ? await db()
        .prepare(
          `SELECT session_id, link_id, amount_minor, currency, presentment_minor, presentment_currency, payer_country, status, updated_at FROM card_payments WHERE status = 'paid' AND link_id IN (${ids.map((_, i) => `?${i + 1}`).join(",")}) ORDER BY updated_at DESC LIMIT 100`,
        )
        .bind(...ids)
        .all<CardPaymentView & { link_id: string }>()
    : { results: [] as (CardPaymentView & { link_id: string })[] };
  return ok({
    links: await Promise.all(links.results.map((l) => linkView(cfg, l, false))),
    orders: orders.results.map((o) => toView(o, "seller")),
    cardPayments: cards.results,
  });
}

export function walletAddress(raw: string | null | undefined): Address | null {
  return raw && isAddress(raw) && raw !== zeroAddress ? getAddress(raw) : null;
}

export const SPONSOR_DEADLINE_SECONDS = SPONSOR_ESCROW_HOURS * 3600;
export { linkMemo };

/** GET /api/sponsor/open-count → how many guest orders wait for a sponsor right now (public, no details). */
export async function openOrderCount(cfg: AppConfig): Promise<number> {
  const now = Date.now();
  const r = await db()
    .prepare("SELECT count(*) AS n FROM guest_orders WHERE chain_id = ?1 AND expires_at > ?2 AND (status = 'OPEN' OR (status = 'ACCEPTED' AND accepted_until < ?2))")
    .bind(cfg.chainId, now)
    .first<{ n: number }>();
  return r?.n ?? 0;
}
