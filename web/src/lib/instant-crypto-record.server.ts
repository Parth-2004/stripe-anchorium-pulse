import { erc20Abi, getAddress, parseEventLogs, type Hex } from "viem";
import { agentPayHubAbi } from "./abi";
import { db } from "./bindings.server";
import { getPublicClient } from "./chain.server";
import { coinForAddress } from "./coins";
import type { AppConfig } from "./config-types";
import { sameAddress } from "./format";
import { paymentRecordParams, usdE8ToCents, usdtWeiToCents, weiToCents, type CryptoPayment, type RecordToken } from "./payment-record-core";
import { getNativeUsdE8 } from "./pricing.server";
import type { Creator } from "./shop.server";
import { stripe, StripeError, stripeConfigured } from "./stripe-client.server";

/**
 * Crypto Instant Pay in Stripe's ledger: after a BNB or USDT Instant Pay from the dashboard is mined, the browser sends
 * only its transaction hash. The Worker reads the receipt from BNB Smart Chain, works out payer, recipient, token,
 * amount and USD value from the chain itself, and reports a guaranteed off-Stripe payment to the Payment Records API
 * (POST /v1/payment_records/report_payment) with the tx hash as the idempotency key. Card and crypto payments then sit
 * in one Stripe ledger. Best effort: the on-chain payment is final either way, and the crypto UI never waits on this.
 */

type ApiResult = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): ApiResult => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string): ApiResult => ({ status, body: { ok: false, error } });

/** Only fresh payments: this logs payments made through Pulse just now, it isn't an importer for old transactions. */
const MAX_AGE_SEC = 30 * 60;

type PaymentRecord = { id: string };

async function readPayment(cfg: AppConfig, txHash: Hex): Promise<Omit<CryptoPayment, "payerVerified" | "explorerTxUrl"> | ApiResult> {
  const client = getPublicClient(cfg);
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: txHash });
  } catch {
    return fail(404, "That transaction isn't on BNB Smart Chain yet.");
  }
  if (receipt.status !== "success") return fail(400, "That transaction failed on-chain.");
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const blockTime = Number(block.timestamp);
  if (Math.floor(Date.now() / 1000) - blockTime > MAX_AGE_SEC) return fail(400, "Only payments from the last 30 minutes are logged.");
  const base = { txHash: txHash.toLowerCase(), chainId: cfg.chainId, blockTime };

  // 1. Through the hub: PaymentSent carries the payer, recipient, token, amount and the contract's own USD value.
  const hub = cfg.hub;
  if (hub) {
    const sent = parseEventLogs({ abi: agentPayHubAbi, eventName: "PaymentSent", logs: receipt.logs.filter((l) => sameAddress(l.address, hub)) })[0];
    if (sent) {
      const coin = coinForAddress(cfg.tokens, sent.args.token);
      if (coin !== "NATIVE" && coin !== "USDT") return fail(400, "Only BNB and USDT payments are logged.");
      return {
        ...base,
        token: coin as RecordToken,
        tokenLabel: coin === "NATIVE" ? cfg.nativeSymbol : "USDT",
        amountWei: sent.args.amount,
        usdCents: usdE8ToCents(sent.args.usdValueE8),
        usdSource: "PaymentSent usdValueE8 (hub oracle)",
        payer: getAddress(sent.args.payer),
        recipient: getAddress(sent.args.recipient),
      };
    }
  }
  const tx = await client.getTransaction({ hash: txHash });
  // 2. A direct BNB transfer: plain value to an address, no calldata.
  if (tx.to && tx.value > 0n && (tx.input === "0x" || tx.input === "0x0")) {
    const price = await getNativeUsdE8(cfg);
    if (price.fallback) return fail(503, "The BNB price is unavailable right now, so the payment can't be valued. Try again shortly.");
    return {
      ...base,
      token: "NATIVE",
      tokenLabel: cfg.nativeSymbol,
      amountWei: tx.value,
      usdCents: weiToCents(tx.value, price.usdE8),
      usdSource: price.source,
      payer: getAddress(tx.from),
      recipient: getAddress(tx.to),
    };
  }
  // 3. A direct USDT transfer sent by this transaction's own sender.
  const usdt = cfg.usdt;
  if (usdt && tx.to && sameAddress(tx.to, usdt)) {
    const t = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter((l) => sameAddress(l.address, usdt)) }).find(
      (e) => sameAddress(e.args.from, tx.from) && e.args.value > 0n,
    );
    if (t) {
      return {
        ...base,
        token: "USDT",
        tokenLabel: "USDT",
        amountWei: t.args.value,
        usdCents: usdtWeiToCents(t.args.value),
        usdSource: "USDT 1:1 USD peg",
        payer: getAddress(t.args.from),
        recipient: getAddress(t.args.to),
      };
    }
  }
  return fail(400, "That transaction isn't a BNB or USDT payment.");
}

/** POST /api/instant-pay/crypto-record {txHash} → {recordId}. Idempotent per transaction. */
export async function recordCryptoPayment(cfg: AppConfig, reporter: Creator, raw: Record<string, unknown>): Promise<ApiResult> {
  if (!stripeConfigured()) return fail(409, "Stripe isn't switched on here.");
  const txHash = typeof raw.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw.txHash.trim()) ? (raw.txHash.trim().toLowerCase() as Hex) : null;
  if (!txHash) return fail(400, "txHash must be the payment's transaction hash.");
  const done = await db().prepare("SELECT record_id, usd_cents, token, amount_wei FROM crypto_payment_records WHERE tx_hash = ?1").bind(txHash).first<{ record_id: string; usd_cents: number; token: string; amount_wei: string }>();
  if (done) return ok({ recordId: done.record_id, usdCents: done.usd_cents, token: done.token, already: true });

  let payment: Awaited<ReturnType<typeof readPayment>>;
  try {
    payment = await readPayment(cfg, txHash);
  } catch (error) {
    console.error("[crypto-record/chain]", (error as Error).message);
    return fail(502, "Couldn't read the transaction from BNB Smart Chain. Try again.");
  }
  if ("status" in payment) return payment;
  if (payment.usdCents < 1) return fail(400, "That payment is worth less than one cent, so it isn't logged.");
  const full: CryptoPayment = {
    ...payment,
    payerVerified: !!reporter.wallet && sameAddress(reporter.wallet, payment.payer),
    explorerTxUrl: cfg.explorerTxBase ? `${cfg.explorerTxBase}${txHash}` : null,
  };
  let record: PaymentRecord;
  try {
    // The tx hash is the idempotency key: a retry, a second tab or a race returns the same Payment Record.
    record = await stripe.post<PaymentRecord>("/v1/payment_records/report_payment", paymentRecordParams(full), `payment-record-${txHash}`);
  } catch (error) {
    const e = error as StripeError;
    console.error("[crypto-record/stripe]", e.message, e.code ?? "", e.requestId ?? "");
    return fail(502, "Couldn't log the payment in Stripe. It's still final on-chain.");
  }
  await db()
    .prepare(
      "INSERT OR IGNORE INTO crypto_payment_records (tx_hash, record_id, chain_id, payer, recipient, token, amount_wei, usd_cents, reporter_sub, block_time, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
    )
    .bind(txHash, record.id, cfg.chainId, full.payer, full.recipient, full.token, full.amountWei.toString(), full.usdCents, reporter.sub, full.blockTime, Date.now())
    .run();
  return ok({ recordId: record.id, usdCents: full.usdCents, token: full.token, already: false });
}
