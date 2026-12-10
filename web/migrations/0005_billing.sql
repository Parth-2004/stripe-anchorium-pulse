-- Stripe Billing for Pulse (2026-12-10). Times are unix milliseconds. Stripe is the system of record for money: these
-- rows only map Pulse accounts to Stripe objects so a signed-in seller can find their own.

-- A seller's Pulse Pro subscription (the seller is Pulse's customer). One row per signed-in account (creator sub).
CREATE TABLE seller_billing (
  owner_sub TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  subscription_id TEXT,
  plan TEXT,
  currency TEXT,
  status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX seller_billing_customer ON seller_billing (customer_id);

-- A seller's own clients abroad (Stripe customers on Pulse's account, billed on the seller's behalf).
CREATE TABLE seller_clients (
  customer_id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  name TEXT NOT NULL,
  country TEXT,
  currency TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX seller_clients_owner ON seller_clients (owner_sub, created_at DESC);

-- Stripe documents a seller sent: invoices, quotes and retainer schedules. link_id is the Pulse payment link that lets
-- the client pay the same invoice in crypto; when that link is paid on-chain, the invoice is marked paid out of band.
CREATE TABLE seller_docs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner_sub TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  link_id TEXT,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  paid_via TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX seller_docs_owner ON seller_docs (owner_sub, created_at DESC);
CREATE INDEX seller_docs_link ON seller_docs (link_id);
