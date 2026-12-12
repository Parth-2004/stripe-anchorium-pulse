/**
 * The pure part of logging crypto Instant Pay payments in Stripe (Payment Records API, POST
 * /v1/payment_records/report_payment): amounts and the request params. No runtime imports, so `node --test` runs it
 * (tests/payment-record.test.mjs). The on-chain verification and the Stripe call live in instant-crypto-record.server.ts.
 *
 * Every number comes from the chain, never from the browser: the token amount from the transaction, and its USD value
 * from the hub's PaymentSent event (usdValueE8), the USDT 1:1 peg, or the Chainlink BNB/USD price.
 */

export type RecordToken = "NATIVE" | "USDT";

/** USD with 8 decimals → whole cents (rounded down). */
export function usdE8ToCents(usdE8: bigint): number {
  return Number(usdE8 / 1_000_000n);
}

/** An 18-decimal coin amount priced at usdE8 per whole coin → whole cents (rounded down). */
export function weiToCents(wei: bigint, usdE8PerCoin: bigint): number {
  return Number((wei * usdE8PerCoin) / 10n ** 24n);
}

/** USDT on BNB Smart Chain has 18 decimals and is counted at $1, like the hub's own USD accounting. */
export function usdtWeiToCents(wei: bigint): number {
  return Number(wei / 10n ** 16n);
}

/** 1234500000000000n → "0.0012345" (exact, trailing zeros trimmed). */
export function weiText(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export type CryptoPayment = {
  txHash: string;
  chainId: number;
  /** "BNB" or "USDT", for people. */
  tokenLabel: string;
  token: RecordToken;
  amountWei: bigint;
  usdCents: number;
  /** Where the USD value came from ("PaymentSent usdValueE8", "USDT 1:1 peg", "Chainlink BNB/USD"). */
  usdSource: string;
  payer: string;
  recipient: string;
  /** Unix seconds of the block that mined it. */
  blockTime: number;
  /** True when the signed-in account is the wallet that sent the transaction. */
  payerVerified: boolean;
  explorerTxUrl: string | null;
};

/** The report_payment params: a guaranteed off-Stripe payment, method and processor "custom", the tx hash as reference. */
export function paymentRecordParams(p: CryptoPayment): Record<string, unknown> {
  const amount = `${weiText(p.amountWei)} ${p.tokenLabel}`;
  const metadata: Record<string, string> = {
    flow: "instant_pay",
    rail: "crypto",
    chain_id: String(p.chainId),
    tx_hash: p.txHash,
    token: p.tokenLabel,
    token_amount: weiText(p.amountWei),
    usd_source: p.usdSource,
    payer_wallet: p.payer,
    recipient_wallet: p.recipient,
    pulse_account_verified: p.payerVerified ? "true" : "false",
  };
  if (p.explorerTxUrl) metadata.explorer = p.explorerTxUrl;
  return {
    amount_requested: { currency: "usd", value: p.usdCents },
    initiated_at: p.blockTime,
    outcome: "guaranteed",
    guaranteed: { guaranteed_at: p.blockTime },
    customer_presence: "on_session",
    payment_method_details: { type: "custom", custom: { display_name: `BNB Smart Chain (${p.tokenLabel})` } },
    processor_details: { type: "custom", custom: { payment_reference: p.txHash } },
    description: `Instant Pay on BNB Smart Chain: ${amount} to ${p.recipient.slice(0, 6)}…${p.recipient.slice(-4)}`,
    metadata,
  };
}
