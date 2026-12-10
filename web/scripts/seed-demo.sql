-- Demo data for the hackathon walkthrough (README "Demo"). Safe to run more than once.
-- Card-only links: the owner is the zero address, so the page offers only Stripe card checkout (test mode) and
-- nothing on-chain can ever be sent to them. Apply with:
--   npx wrangler d1 execute stripe-anchorium-pulse --remote --file scripts/seed-demo.sql
INSERT OR IGNORE INTO pay_links (id, chain_id, owner, owner_handle, fiat, amount_minor, note, status, expires_at, created_at, creator_sub)
VALUES
  ('demologo99', 56, '0x0000000000000000000000000000000000000000', NULL, 'INR', 49900, 'Logo design for a hackathon team', 'open', NULL, 1796860800000, 'demo'),
  ('demodinner', 56, '0x0000000000000000000000000000000000000000', NULL, 'USD', 1200, 'Dinner split: your share', 'open', NULL, 1796860800000, 'demo'),
  ('democoach5', 56, '0x0000000000000000000000000000000000000000', NULL, 'EUR', 2500, 'One hour of agent-building coaching', 'open', NULL, 1796860800000, 'demo');
