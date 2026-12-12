<div align="center">

# Anchorium Pulse · Stripe edition

**Crypto and everyday money, in one payment link.**
Pay any `.ai` Agent ID by card, UPI or crypto. Get paid in crypto without cashing anything out. Keep every payment in one set of Stripe books.

[Live app](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev) ·
[Billing Lab](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/lab) ·
[Stripe deep-dive](docs/STRIPE.md) ·
[Agent ID submission](SUBMISSION.md)

`Stripe test mode` · `BNB Smart Chain` · `Cloudflare Workers` · `Next.js` · `MIT`

</div>

---

## The idea

Most people who could pay you have normal money: a card, a bank app, UPI. Most of what you hold may be crypto. Today,
moving between the two means an exchange, a withdrawal, fees and days of waiting.

**Anchorium Pulse lets the two sides meet directly.** The payer uses the money they already have. The seller gets
paid in BNB or USDT straight to their own wallet, or in normal money. Nobody has to buy crypto to pay, and nobody has
to withdraw crypto to get paid. Every party is a verified Binance **Agent ID** (`name.ai`), so you always know who is
on the other side.

**Stripe is the fiat half of that idea, not a replacement for it.** Stripe takes the card payments, writes the
invoices, quotes and retainers, and keeps the ledger. When a client pays a Stripe invoice in crypto instead, Pulse
verifies the payment on-chain and marks the Stripe invoice paid. Card and crypto end up in the same books.

> **Card in, crypto out, one ledger.**

## Try it now

| | |
|---|---|
| App | <https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev> |
| Billing Lab (no sign-in) | [/lab](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/lab) |
| Demo payment links | [₹499](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/l/demologo99) · [$12](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/l/demodinner) · [€25](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/l/democoach5) |
| Health check | [/api/health](https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev/api/health) (reports `stripe: {enabled, mode}`) |

Stripe runs in **test mode**, so no real money moves on cards. Use any future expiry, any CVC and any postcode:

| Test card | Result |
|---|---|
| `4242 4242 4242 4242` | Succeeds |
| `4000 0027 6000 3184` | Asks for 3D Secure, then succeeds |
| `4000 0000 0000 9995` | Declined (insufficient funds) |

## How it works, in 6 steps

1. **Sign in.** Use a crypto wallet (Sign-In with Ethereum), Google or GitHub. A wallet sign-in also fills in where
   you get paid.
2. **Create a payment link.** Open **Orders → Request money**, pick ₹, $ or €, enter the amount and what it is for.
   Pulse gives you a link (`/l/<id>`) and a QR code. You are paid to your `0x` wallet today, or to your `.ai` name once
   the AgentPayHub contract is live.
3. **Share it with anyone, anywhere.** The payer opens the link and picks how to pay:
   - **Card** through Stripe Checkout, shown in their own currency (Adaptive Pricing). They never touch crypto.
   - **Wallet** in BNB or USDT, sent straight to you. Pulse checks the transaction on-chain before it counts.
   - **UPI** or **No wallet** (guest checkout through a sponsor) once the contract is live. See
     [Feature status](#feature-status).
4. **Stripe confirms the card payment.** The payer comes back to the link and sees "Waiting for Stripe…" and then
   **✓ Paid by card**. Only Stripe's signed webhook, or a server-side read of the Checkout Session, can mark a payment
   paid. A faked success page proves nothing.
5. **Bill clients abroad with Stripe.** On **Billing**, add a client and send a Stripe invoice, quote or monthly
   retainer. Each one carries two ways to pay: Stripe's hosted card page and a Pulse crypto link. If the client pays
   in crypto, Pulse verifies it on-chain and marks the Stripe invoice **paid out of band**, with the transaction on it.
6. **See everything in one place.** **Orders → Card payments** lists every card payment with the amount, the currency
   the payer saw and their country. Your Stripe invoices show card and crypto payments side by side. Sellers on
   **Pulse Pro** pay Pulse through Stripe Billing, metered per settled payment.

## How Stripe is used

Pulse talks to the Stripe API directly with `fetch` (no SDK, so the Worker stays small enough for Workers Free), with
the API version pinned to `2024-12-18.acacia`.

```mermaid
flowchart LR
  P[Payer with a card] -->|Stripe Checkout| S[(Stripe)]
  C[Client paying in crypto] -->|BNB / USDT| BSC[BNB Smart Chain]
  S -->|signed webhook| W[Pulse API Worker]
  BSC -->|verified tx receipt| W
  W -->|mark invoice paid out of band| S
  W -->|meter event per settled payment| S
  W --> D[(D1: links, card payments, seller docs)]
  S --> L[One Stripe ledger: invoices, quotes, retainers, Pulse Pro]
```

| What it does | Stripe products | Code |
|---|---|---|
| **Card payments on payment links.** One Checkout Session per payment with inline `price_data` (no catalog products needed), required billing address, an "Export of services" description for the India-based account, and Adaptive Pricing so the payer sees their local currency. | Checkout, webhooks | `web/src/lib/stripe-core.ts`, `web/src/lib/stripe.server.ts`, `web/worker/routes/stripe.ts` |
| **Instant Pay by card.** A Card tile beside BNB and USDT on the dashboard's Instant Pay. The same recipient checks as the crypto rail, server-side currency and minor-unit validation, one Checkout Session per attempt (idempotency key per attempt), metadata `flow: instant_pay` with the recipient and payer wallets and the memo. The webhook marks it paid; the dashboard shows "Waiting for Stripe to confirm…" until then. | Checkout, webhooks | `web/src/lib/instant-card-core.ts`, `web/src/lib/instant-card.server.ts`, `web/worker/routes/instant-card.ts` |
| **Crypto Instant Pay in the same ledger.** A mined BNB/USDT Instant Pay is verified on-chain and reported to Stripe as a guaranteed off-Stripe payment, with the tx hash as reference and idempotency key. Every number comes from the chain, not the browser. | Payment Records | `web/src/lib/instant-crypto-record.server.ts` |
| **Street Checkout (crypto → UPI) in the same ledger.** A traveler pays a shop's UPI QR with BNB or USDT through a bonded Agent ID helper (PulseCheckout). Each settled order is reported once as a guaranteed INR payment record; no UPI ID or UTR leaves Pulse. | Payment Records | `web/src/lib/street-checkout-core.ts`, [docs/STREET_CHECKOUT.md](docs/STREET_CHECKOUT.md) |
| **Webhook as the source of truth.** `Stripe-Signature` is verified (HMAC-SHA256, 5-minute tolerance, constant-time compare). `checkout.session.completed`, `async_payment_succeeded`, `async_payment_failed` and `expired` are applied idempotently: a replay can't count twice and a late failure can't undo a payment. `invoice.paid` updates seller invoices. | Webhooks | `web/worker/routes/stripe.ts` |
| **Invoices to clients abroad, payable by card or crypto.** A Stripe Invoice with a "Pay in crypto" custom field that links a Pulse payment link. A verified on-chain payment calls `/v1/invoices/:id/pay` with `paid_out_of_band`. | Invoicing, hosted invoice page, custom fields, out-of-band payments | `web/src/lib/billing-seller.server.ts` |
| **Quotes.** A finalized quote with a PDF. When the client accepts, Stripe turns it into an invoice, which Pulse sends with a crypto link. | Quotes, quote PDF | same |
| **Retainers.** Monthly billing as a Subscription Schedule: a pilot phase at a lower fee, then the full fee, then it ends by itself. Each month is an invoice payable by card or crypto. | Subscription Schedules, `send_invoice` | same |
| **Pulse Pro, how Pulse earns.** On-chain payments stay fee-free. Sellers pay a monthly fee plus a metered fee per payment Pulse settles for them (card or on-chain). One price in seven currencies (USD, EUR, GBP, INR, SGD, AED, JPY). New sellers get launch credits worth 20 payments. Plan switches are previewed first; self-service in the customer portal. | Billing subscriptions, Billing Meters and meter events, `currency_options`, credit grants, invoice previews, prorations, customer portal | `web/src/lib/billing-catalog.server.ts`, `web/src/lib/billing-model.ts` |
| **Billing Lab.** A public page that fast-forwards a year of one seller on a test clock and audits every invoice: Lena (Berlin, Pro in EUR, launch credits, a usage alert at 40 payments) and her client Northwind (Austin, a USD retainer paid by card in odd months and USDT in even months). | Test clocks, meters, credit grants, billing alerts, schedules, invoice previews | `web/src/lib/billing-lab.server.ts`, `/lab` |

**Privacy and safety.** The D1 tables `card_payments` and `instant_card_payments` keep amounts, currencies, wallets, the
memo and the billing country only: never names, emails or card data. `crypto_payment_records` keeps on-chain facts only. Card details only ever go to Stripe's hosted pages. The Stripe client refuses any key that is not a
test-mode key (`sk_test_…` or `rk_test_…`).

## Feature status

The Stripe features run today. The on-chain features that go through the **AgentPayHub** contract are built and tested,
but the contract is not deployed yet, so the app shows "Needs the AgentPayHub contract" for them.

| Feature | Status |
|---|---|
| Payment links, card payments (Stripe Checkout), wallet payments to a `0x` address | ✅ Works now |
| Pulse Pro, clients, invoices, quotes, retainers (Stripe Billing) | ✅ Works now |
| Billing Lab (Stripe test clocks) | ✅ Works now |
| Instant Pay to a `0x` address (BNB, USDT or card via Stripe Checkout), payment PIN, AI agent CLI, activity feed | ✅ Works now |
| Street Pay: pay any UPI QR with BNB or USDT through a bonded Agent ID helper; Helper Desk; shop confirmation link | ⏳ Needs PulseCheckout (QR scanning and live quotes work now) |
| Smart Escrow and the soulbound trust score | ⏳ Needs AgentPayHub |
| Split Bill | ⏳ Needs AgentPayHub |
| Guest checkout ("No wallet") and the Sponsor Desk | ⏳ Needs AgentPayHub |
| Get paid by UPI | ⏳ Needs AgentPayHub |
| Activating a `.ai` profile, receipts | ⏳ Needs AgentPayHub |

**Guest checkout does not use Stripe.** A guest with no wallet pays a verified Agent ID **sponsor** by UPI. The sponsor
has already locked the same amount in escrow for the seller, and releases it once the UPI money arrives. That is the
core idea in its purest form: the sponsor swaps crypto for rupees peer to peer, and nobody goes through an exchange.
Orders are capped at ₹2,000.

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 16 (static export), React 19, TypeScript 5.9, Tailwind CSS 4, TanStack Query 5, lucide-react, qrcode-generator, jsQR (camera QR fallback) |
| Wallets and chain | wagmi 3, viem 2, Sign-In with Ethereum |
| API | Hono 4 on a Cloudflare Worker, zod validation, HMAC session cookies, Google and GitHub OAuth, Workers rate limiting |
| Data | Cloudflare D1 (SQLite) with SQL migrations; a Cron Trigger indexes contract events and runs Street Checkout upkeep (PII purge, Stripe retries) every minute |
| Hosting | Cloudflare Workers Free, with pages served by Workers Static Assets (0 Worker CPU per page view) |
| Payments (fiat) | Stripe Checkout, webhooks, Invoicing, Quotes, Subscription Schedules, Billing Meters, credit grants, customer portal, test clocks, all in test mode |
| Payments (crypto) | BNB and USDT (BEP-20) on BNB Smart Chain; Chainlink BNB/USD feed for receipt labels |
| Identity | Binance Agent ID (SPACE ID soulbound ERC-721) as the payment identity on both sides |
| Smart contracts | Solidity 0.8.24, Foundry, OpenZeppelin (Ownable2Step, Pausable, ReentrancyGuard, SafeERC20); unit, fuzz, invariant and mainnet-fork tests |
| AI agents | Binance Agentic Wallet `baw` CLI and the Pulse agent skill (`skill/anchorium-pulse/SKILL.md`) |
| Quality | GitHub Actions for contracts, web and secret scanning; gitleaks pre-commit hook; `node --test` unit tests |

## Architecture

```mermaid
flowchart LR
  subgraph Users
    B[Browser]
    A[AI agent + baw CLI]
  end
  subgraph CF["Cloudflare Workers (Free)"]
    S[Static pages<br/>Next.js export]
    W[API Worker<br/>Hono]
    C[Cron indexer]
    D[(D1)]
  end
  subgraph Stripe["Stripe (test mode)"]
    K[Checkout]
    I[Invoices, Quotes,<br/>Schedules, Billing]
  end
  subgraph BSC["BNB Smart Chain"]
    H[AgentPayHub]
    ID[Agent ID]
  end
  B --> S
  B -->|/api| W
  A -->|/api| W
  B -->|wallet tx| BSC
  W --> D
  W <-->|REST + signed webhooks| Stripe
  W -->|verifies txs| BSC
  C -->|getLogs| H
  H -->|isAgentHolder| ID
```

```
contracts/   AgentPayHub (payments, escrow, splits, trust score) and PulseCheckout (crypto-to-UPI checkout, not wired
             into the app yet), Foundry tests
web/         Next.js pages (src/app), the API Worker (worker/), D1 migrations, unit tests
skill/       Agent skill for the Agentic Wallet CLI
scripts/     Fork rehearsal, load test, crawl, deploy cost and other tooling
docs/        STRIPE.md, DEPLOY.md, LAUNCH_DAY.md, RUNBOOK.md, evidence
```

## Run it locally

```bash
cd web
npm ci

# .dev.vars (never committed)
#   AUTH_SECRET=<openssl rand -hex 32>
#   STRIPE_SECRET_KEY=sk_test_...
#   STRIPE_WEBHOOK_SECRET=whsec_...   (stripe listen prints one)
npx wrangler d1 migrations apply stripe-anchorium-pulse --local
npm run deploy:dry && npx wrangler dev            # http://127.0.0.1:8787
stripe listen --forward-to localhost:8787/api/stripe/webhook

# Checks (the same as CI)
npm run lint && npm run typecheck && npm run test:unit
npm run stripe:e2e -- http://127.0.0.1:8787       # Billing Lab end to end on Stripe test mode

# Contracts
cd ../contracts && forge test
```

## Deploy

```bash
cd web
npx wrangler d1 create stripe-anchorium-pulse     # put the id in wrangler.jsonc
npx wrangler secret put AUTH_SECRET
npx wrangler secret put STRIPE_SECRET_KEY         # sk_test_...
npm run deploy                                    # build, bundle check, D1 migrations, deploy
STRIPE_SECRET_KEY=sk_test_... npm run stripe:setup -- <SITE_URL>   # webhook endpoint + Pulse Pro catalog
npx wrangler secret put STRIPE_WEBHOOK_SECRET     # the whsec_ that stripe:setup printed
npx wrangler d1 execute stripe-anchorium-pulse --remote --file scripts/seed-demo.sql   # demo links
```

More detail: [docs/STRIPE.md](docs/STRIPE.md), [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Limits and safety

- Hackathon project, **not audited**. Card payments run in Stripe test mode only.
- Card payments are collected on Pulse's own Stripe test account and recorded against the seller's link. Paying
  sellers out from Stripe is not built in this edition.
- Crypto payments are final once confirmed on-chain. Use small amounts (₹10 to ₹50).
- Pulse never holds your crypto, never asks for a seed phrase or private key, and charges no fee on on-chain payments.

## License

MIT
