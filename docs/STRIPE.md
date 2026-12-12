# Anchorium Pulse on Stripe

Anchorium Pulse lets anyone pay a verified `.ai` Agent ID in ₹, $ or €, settled in BNB or USDT on BNB Smart Chain, with
escrow, split bills, payment links and guest checkout. This edition adds Stripe as the fiat side and the ledger:
**card in, crypto out, one set of books**. Pulse's customers are sellers and their clients **outside India**: a seller in
Berlin billing a client in Austin, paying Pulse in euros, getting paid by card or in USDT.

## What Stripe does in Pulse

| Flow | Stripe products | Where |
|---|---|---|
| **Pay a payment link by card from any country.** The payer never touches crypto; the seller's link counts it, and a signed webhook is the only thing that marks it paid. | Checkout (Adaptive Pricing, billing address, export description), webhooks | `/l/<id>` · `worker/routes/stripe.ts` |
| **Instant Pay by card.** On the dashboard's Instant Pay, a **Card** tile sits beside BNB and USDT. Same "Send to" checks as the crypto rail (no zero address, no contract, not your own wallet), amount in ₹/$/€ validated and converted to minor units on the server, one Checkout Session per attempt (idempotency key per attempt), metadata `{flow: "instant_pay", recipient_wallet, payer_wallet, memo}`. The payer returns to `/dashboard` with the session id and sees "Waiting for Stripe to confirm…" until the signed webhook (or a server-side read of the session) marks it paid. Listed under Orders → Card payments for both payer and recipient. | Checkout (Adaptive Pricing, billing address, export description), webhooks | `/dashboard` · `src/lib/instant-card-core.ts`, `src/lib/instant-card.server.ts`, `worker/routes/instant-card.ts` |
| **Crypto Instant Pay in the Stripe ledger.** After a BNB or USDT Instant Pay is mined, the browser sends only the tx hash. The Worker reads payer, recipient, token, amount and USD value from BNB Smart Chain (PaymentSent `usdValueE8`, the USDT peg or Chainlink BNB/USD) and reports a guaranteed off-Stripe payment with the tx hash as `payment_reference` and as the idempotency key. Best effort: it never blocks the crypto payment. | Payment Records (`/v1/payment_records/report_payment`, custom payment method and processor) | `src/lib/payment-record-core.ts`, `src/lib/instant-crypto-record.server.ts` |
| **Street Checkout (crypto → UPI) in the Stripe ledger.** A traveler locks BNB/USDT in PulseCheckout; a bonded Agent ID helper pays the shop's UPI QR. When the order settles on-chain, the Worker reports it once: INR amount in paise, `initiated_at` = lock, `guaranteed` at settlement, custom payment method "Anchorium Pulse Crypto-to-UPI (BSC)", the settle tx as `payment_reference`, idempotency key `street_checkout_settle_<order>_<tx>`. No UPI ID, UTR or shop name is sent. Failures retry from the cron with backoff (`stripe_ledger_sync`). See [STREET_CHECKOUT.md](STREET_CHECKOUT.md). | Payment Records (`report_payment`; `report_refund` wired) | `/street-pay`, `/helper-desk` · `src/lib/street-checkout-core.ts` |
| **Invoices to clients abroad, payable by card or crypto.** A Stripe Invoice with a "Pay in crypto" custom field linking a Pulse payment link. Card → Stripe's hosted invoice page. Crypto → when the on-chain payment is verified, Pulse marks the invoice **paid out of band** and writes the transaction on it. | Invoicing, hosted invoice page, `paid_out_of_band`, custom fields | `/billing` · `src/lib/billing-seller.server.ts` |
| **Quotes.** Finalized quote with PDF; when the client accepts, Stripe turns it into an invoice, which Pulse sends with a crypto link. | Quotes, quote PDF, quote → invoice | `/billing` |
| **Retainers.** Monthly retainers as Subscription Schedules: a pilot phase at a lower fee, the full fee, then it ends by itself. Each month is an invoice payable by card or crypto. | Subscription Schedules (phases, iterations, `end_behavior: cancel`), `send_invoice` | `/billing` |
| **Pulse Pro** (how Pulse earns: on-chain payments stay fee-free). A monthly platform fee plus a **metered** fee per payment Pulse settles for the seller (card or on-chain). One price, seven currencies. New sellers get **launch credits** (20 payments). Plan switches are previewed first. Self-service in the customer portal. | Billing subscriptions, Billing Meters + meter events, multi-currency prices (`currency_options`), credit grants, credit balance summary, invoice previews (`create_preview`), prorations, customer portal, Checkout | `/billing` · `src/lib/billing-catalog.server.ts` |
| **Metering every settled payment.** Card payments (webhook), paid invoices (webhook `invoice.paid`) and on-chain payments of links (verified receipt) each send one meter event with an idempotent identifier. | Billing Meters | `meterSettledPayment`, `meterInvoicePaid` |
| **Billing Lab** (public, no sign-in). A year of one seller fast-forwarded on a **test clock** and audited invoice by invoice: Lena (Berlin, Pro in EUR, launch credits, usage alert) and her client Northwind (Austin, USD retainer schedule, paying by card in odd months and USDT in even months). | Test clocks, meters, credit grants, billing alerts, schedules, invoice previews (incl. a Scale what-if), out-of-band payments | `/lab` · `src/lib/billing-lab.server.ts` |

Cross-border details: prices in USD, EUR, GBP, INR, SGD, AED and JPY; clients carry their address (required on export
invoices from an India-based account) and an "Export of services" footer; Checkout presents the buyer's currency.

## Demo script (5 minutes)

1. **Landing page** → "Card in, crypto out, one ledger" section.
2. **Pay a link by card from abroad**: open `/l/democoach5` (€25) → Card → test card `4242 4242 4242 4242` → back on the
   link, the payment shows as confirmed by Stripe's webhook.
   Or from the **dashboard** (signed in): Instant Pay → **Card** → a `0x` wallet, ₹50 → *Pay ₹50 by card* → test card →
   back on the dashboard, "Waiting for Stripe to confirm…" turns into **✓ Paid by card**, and Orders lists it.
3. **Billing Lab** (`/lab`) → *Start the lab* (shows every Stripe object created, each linking to the Dashboard) →
   *Run the whole year*. Watch the test clock move month by month; Lena's next invoice preview updates (credits used
   up in month 2), the usage alert fires at 40 payments, Northwind's retainer moves from the $800 pilot to $1,200 and
   alternates card / USDT. End state: **25 of 25 invoices match**, 0 mismatches.
4. **Billing** (`/billing`, signed in) → *Subscribe with Stripe Checkout* (Pro, local currency) → back with launch
   credits → *Add a client* (e.g. Germany, EUR) → *Invoice* → the result shows both the Stripe card page and the
   Pulse crypto link → *Quote* → PDF → *Client accepted* → invoice with crypto link → *Retainer* with a pilot phase.
5. Open any id in the Stripe Dashboard (test mode) to show the real objects.

## Run and deploy

```bash
cd web
npm ci
# .dev.vars: AUTH_SECRET, STRIPE_SECRET_KEY=sk_test_…, STRIPE_WEBHOOK_SECRET=whsec_… (stripe listen prints one)
npx wrangler d1 migrations apply stripe-anchorium-pulse --local
npm run deploy:dry && npx wrangler dev          # http://127.0.0.1:8787
npm run stripe:e2e -- http://127.0.0.1:8787    # Billing Lab end to end against Stripe test mode
```

Production (Cloudflare Workers Free + D1): `npx wrangler d1 create stripe-anchorium-pulse`, put its id in
`wrangler.jsonc`, `npx wrangler secret put STRIPE_SECRET_KEY` / `AUTH_SECRET`, `npm run deploy`, then
`STRIPE_SECRET_KEY=… npm run stripe:setup -- <SITE_URL>` and `npx wrangler secret put STRIPE_WEBHOOK_SECRET` with the
printed secret. The webhook endpoint's `checkout.session.*` events serve both payment links and Instant Pay by card,
so Instant Pay needs no Dashboard change. Seed the demo links: `npx wrangler d1 execute stripe-anchorium-pulse --remote --file scripts/seed-demo.sql`.

Safety: the Billing code refuses live keys (`sk_live_…`); everything runs in Stripe test mode. The API version is
pinned (`2024-12-18.acacia`). No Stripe SDK: plain `fetch`, so the Worker stays within Workers Free.
