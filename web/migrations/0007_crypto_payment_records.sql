-- Crypto Instant Pay payments logged in Stripe (2026-12-12): after a BNB or USDT Instant Pay is verified on BNB Smart
-- Chain, Pulse reports it to Stripe's Payment Records API so card and crypto payments sit in one Stripe ledger. One row
-- per transaction (the Stripe call uses the tx hash as its idempotency key too). Every value here is read from the chain.
--   token       NATIVE (BNB) or USDT
--   amount_wei  the exact token amount (18 decimals), as a decimal string
--   usd_cents   its USD value when it was mined (PaymentSent usdValueE8, the USDT peg or Chainlink BNB/USD)
--   reporter_sub the signed-in account that reported it; payer is the wallet that sent it
CREATE TABLE crypto_payment_records (
  tx_hash TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  payer TEXT NOT NULL,
  recipient TEXT NOT NULL,
  token TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  usd_cents INTEGER NOT NULL,
  reporter_sub TEXT,
  block_time INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX crypto_payment_records_reporter ON crypto_payment_records (reporter_sub, created_at DESC);
