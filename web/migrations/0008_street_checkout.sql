-- Lane 1: Crypto-to-UPI Street Checkout (2026-12-12). A traveler locks BNB or USDT in PulseCheckout for a shop that
-- only takes UPI; a bonded Agent ID helper pays the shop from their own UPI app. See docs/STREET_CHECKOUT.md.
--
-- No plaintext PII on-chain: PulseCheckout only ever sees vendorCommit = keccak256(abi.encode(salt, upiIdLowercase))
-- and utrHash = keccak256(abi.encode(onchainId, utr, salt)). The UPI ID, shop name, salt, UTR and vendor-confirm token
-- live in street_order_secrets, AES-GCM encrypted (key derived from AUTH_SECRET), and the cron hard-deletes each row
-- at purge_at (30 days after the order ends; 24 hours for a draft that never locked).

-- One order per row. Status is the app's view of the on-chain order (see STREET_STATUSES in street-checkout-core.ts):
-- DRAFT → LOCKED → ACCEPTED → UPI_PAID → SETTLED, with LOCKED ← ACCEPTED (lapse), CANCELLED, DISPUTED, REFUNDED,
-- NEUTRAL_REFUND and EXPIRED (a draft that was never locked).
CREATE TABLE street_orders (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  checkout TEXT,                          -- PulseCheckout address the order lives in (lower-case)
  onchain_id TEXT,                        -- PulseCheckout order id (decimal), set by verify-lock
  status TEXT NOT NULL DEFAULT 'DRAFT',
  traveler TEXT NOT NULL,                 -- the signed-in wallet that creates and locks the order (lower-case)
  traveler_sub TEXT NOT NULL,
  helper TEXT,                            -- the helper who accepted (lower-case); cleared on lapse
  token TEXT NOT NULL,                    -- NATIVE | USDT
  amount_inr_paise INTEGER NOT NULL,      -- what the shop is paid, in paise (₹10 – ₹2,000)
  fee_inr_paise INTEGER NOT NULL,         -- the helper's fee, in paise (1–2 %, at least ₹5)
  fee_bps INTEGER NOT NULL,
  amount_wei TEXT NOT NULL,               -- crypto covering amount_inr_paise
  fee_wei TEXT NOT NULL,
  bond_wei TEXT,                          -- the helper's bond, fixed by the contract at createOrder
  usd_e8 TEXT NOT NULL,                   -- USD value of amount_wei at quote time (8 decimals)
  inr_per_usd_e8 TEXT NOT NULL,
  bnb_usd_e8 TEXT,                        -- Chainlink BNB/USD used for a BNB quote
  price_source TEXT NOT NULL,
  quote_expires_at INTEGER NOT NULL,      -- unix seconds
  accept_by INTEGER NOT NULL,             -- unix seconds, passed to createOrder
  upi_hash TEXT NOT NULL,                 -- vendorCommit (0x…32 bytes)
  utr_hash TEXT,                          -- set by markPaid
  area TEXT,                              -- optional "city / area" the traveler typed, shown to helpers (never the shop)
  lock_tx TEXT,
  lock_block_time INTEGER,
  accept_tx TEXT,
  accepted_at INTEGER,
  upi_deadline INTEGER,                   -- on-chain payBy: accepted_at + 15 min
  paid_tx TEXT,
  paid_block INTEGER,
  confirm_by INTEGER,                     -- on-chain confirmBy: paid + 60 min (auto-release after this)
  dispute_tx TEXT,
  resolve_by INTEGER,                     -- on-chain resolveBy: dispute + 72 h
  settle_tx TEXT,
  settle_block_time INTEGER,
  settled_by TEXT,                        -- BUYER_CONFIRM | FINALIZE | ARBITER
  refund_tx TEXT,
  end_tx TEXT,                            -- the tx that cancelled / lapsed-and-cancelled the order
  stripe_payment_record_id TEXT,          -- pr_… once the settlement is in Stripe's ledger
  stripe_sync_status TEXT NOT NULL DEFAULT 'NOT_STARTED',  -- NOT_STARTED | PENDING_RETRY | SYNCED | FAILED
  synced_at INTEGER NOT NULL DEFAULT 0,   -- last read of the on-chain order (ms)
  purge_at INTEGER,                       -- when the secrets row is hard-deleted (ms)
  pii_purged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX street_orders_onchain ON street_orders (chain_id, checkout, onchain_id) WHERE onchain_id IS NOT NULL;
CREATE INDEX street_orders_status ON street_orders (status, updated_at);
CREATE INDEX street_orders_traveler ON street_orders (traveler, created_at DESC);
CREATE INDEX street_orders_helper ON street_orders (helper, created_at DESC);

-- PII, isolated: only street-checkout-core.ts reads it, and only for the matched helper (reveal-upi), the traveler
-- (their own vendor-confirm link) and the cron purge. Every value is AES-GCM sealed ("v1.<iv>.<ciphertext>").
CREATE TABLE street_order_secrets (
  order_id TEXT PRIMARY KEY REFERENCES street_orders (id),
  upi_id TEXT NOT NULL,                   -- sealed, normalised (lower-case) VPA
  merchant_name TEXT,                     -- sealed pn, if the QR had one
  salt TEXT NOT NULL,                     -- sealed 32-byte salt for upi_hash and utr_hash
  utr TEXT,                               -- sealed 12-digit UTR, once the helper submits it
  vendor_confirm_token_hash TEXT,         -- sha256 of the current vendor-confirm token (lookup)
  vendor_confirm_token TEXT,              -- sealed token, so the traveler can show the link again
  vendor_confirmed_state TEXT,            -- RECEIVED | NOT_RECEIVED (one answer per helper acceptance)
  vendor_confirmed_at INTEGER,
  purge_at INTEGER                        -- hard-delete time (ms); NULL while the order is live
);
CREATE UNIQUE INDEX street_order_secrets_token ON street_order_secrets (vendor_confirm_token_hash) WHERE vendor_confirm_token_hash IS NOT NULL;
CREATE INDEX street_order_secrets_purge ON street_order_secrets (purge_at) WHERE purge_at IS NOT NULL;

-- Append-only audit timeline (no PII: hashes, tx hashes, addresses and states only).
CREATE TABLE street_order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- DRAFTED, REQUOTED, LOCKED, ACCEPTED, UPI_REVEALED, UPI_PAID, LAPSED, …
  from_status TEXT,
  to_status TEXT,
  tx_hash TEXT,
  actor TEXT,                             -- wallet (lower-case) or "vendor" / "cron" / "chain"
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX street_order_events_order ON street_order_events (order_id, id);
CREATE TRIGGER street_order_events_no_update BEFORE UPDATE ON street_order_events BEGIN SELECT RAISE(ABORT, 'street_order_events is append-only'); END;
CREATE TRIGGER street_order_events_no_delete BEFORE DELETE ON street_order_events BEGIN SELECT RAISE(ABORT, 'street_order_events is append-only'); END;

-- Stripe Payment Records sync (report_payment on SETTLED, report_refund if a reported payment is ever refunded).
-- One row per (order, kind); the idempotency key is fixed at first attempt, so retries can never create a duplicate.
CREATE TABLE stripe_ledger_sync (
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- payment | refund
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,                   -- PENDING_RETRY | SYNCED | FAILED
  payment_record_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, kind)
);
CREATE INDEX stripe_ledger_sync_due ON stripe_ledger_sync (status, next_attempt_at);
