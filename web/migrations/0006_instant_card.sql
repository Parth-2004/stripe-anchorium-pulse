-- Instant Pay by card (2026-12-12): the dashboard's Instant Pay panel can pay a wallet by card through Stripe Checkout.
-- One row per Checkout Session. Separate from card_payments (payment links) so the link flow is untouched. Stripe's
-- signed webhook is the only thing that moves a row to 'paid'. Times are unix milliseconds.
--   recipient       the checksummed 0x wallet the payment is for (validated like a direct wallet payment)
--   recipient_label "name.ai" when paid by name, else null
--   payer_sub       the signed-in payer's account (creator sub, as on pay_links), null if the row came from the webhook first
--   payer_wallet    the payer's wallet when they signed in with one, else null
-- Like card_payments, only the payer's billing country is kept, never their name or address.
CREATE TABLE instant_card_payments (
  session_id TEXT PRIMARY KEY,
  payment_intent TEXT,
  recipient TEXT NOT NULL,
  recipient_label TEXT,
  payer_sub TEXT,
  payer_wallet TEXT,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  memo TEXT NOT NULL DEFAULT '',
  presentment_minor INTEGER,
  presentment_currency TEXT,
  payer_country TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX instant_card_payer ON instant_card_payments (payer_sub, updated_at DESC);
CREATE INDEX instant_card_recipient ON instant_card_payments (recipient, updated_at DESC);
