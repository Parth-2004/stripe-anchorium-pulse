# Street Checkout (Lane 1: crypto → UPI)

A traveler in India pays any shop's UPI QR with BNB or USDT. A local helper with a verified Agent ID pays the shop in rupees from their own UPI app and receives the crypto. Pulse never touches rupees. Stripe sees only the settled order, as an off-Stripe **Payment Record**; there is no card, no Checkout and no fiat ↔ crypto exchange on Stripe.

The money and the deadlines live in **PulseCheckout** ([CHECKOUT_CONTRACT.md](CHECKOUT_CONTRACT.md)). The Worker keeps the UPI details private, decides who may see them, and keeps the order in step with the chain.

| Page | Who | What |
|---|---|---|
| `/street-pay` | Traveler (SIWE wallet) | Scan the shop's QR (camera, photo or typed UPI ID), live quote, lock, follow the order, confirm / dispute / reopen / refund, claim |
| `/helper-desk` | Helper (SIWE wallet with an Agent ID) | Register, open orders, accept with a bond, reveal the UPI ID, pay, enter the UTR, release; arbiter: disputes with evidence |
| `/vendor-confirm/<token>` | Shopkeeper (no sign-in) | "Did you receive ₹X by UPI?" One answer per helper. Evidence only: it never moves money |
| `/orders` → Street payments | Both | Status, `pr_…` Stripe record, BscScan link |

## Flow and states

```mermaid
stateDiagram-v2
    [*] --> DRAFT: QR parsed, quote (120 s), salt, upi_hash
    DRAFT --> LOCKED: createOrder verified (receipt + OrderCreated matches the quote)
    DRAFT --> EXPIRED: never locked (cron, 1 h after the quote)
    LOCKED --> ACCEPTED: helper bonds 100 % (Agent ID checked on-chain)
    LOCKED --> CANCELLED: traveler cancels, or nobody accepts by acceptBy
    ACCEPTED --> UPI_PAID: markPaid(utrHash) within 15 min
    ACCEPTED --> LOCKED: lapse (10 % of the bond to the traveler; that helper can't take it again)
    ACCEPTED --> CANCELLED: lapse after acceptBy
    UPI_PAID --> SETTLED: traveler confirms, or anyone finalizes after 60 min
    UPI_PAID --> DISPUTED: traveler disputes within 60 min
    DISPUTED --> SETTLED: arbiter rules for the helper
    DISPUTED --> REFUNDED: arbiter rules for the traveler (bond to the traveler too)
    DISPUTED --> NEUTRAL_REFUND: no ruling in 72 h (refund; bond back to the helper)
```

The chain is the source of truth. Every endpoint that is told about a transaction re-reads the order with `getOrder` and moves the database forward along this graph (several steps at once if needed). A request that doesn't fit the order's state answers **409**; replaying the same transaction answers 200 with `already: true`. The cron catches up orders nobody reported (every minute, orders not read for 30 s).

**Reveal gate (lock first).** `POST /orders/:id/reveal-upi` returns the UPI ID and shop name only when, at that moment on-chain: the order is ACCEPTED or PAID, its `helper` is the signed-in SIWE wallet, the bond is posted, and that wallet still holds an Agent ID. Everyone else gets 403 (401 without a wallet session). The open-orders list carries amount, coin, fee, bond, area and deadline only.

## Privacy

| Where | What |
|---|---|
| On-chain | `vendorCommit = keccak256(abi.encode(bytes32 salt, string upiIdLowercase))` and `utrHash = keccak256(abi.encode(uint256 id, string utr, bytes32 salt))`. A 32-byte random salt per order, so neither can be guessed from a list of UPI IDs or 10¹² UTRs. |
| D1 `street_order_secrets` | UPI ID, shop name, salt, UTR and the vendor-confirm token, each AES-256-GCM sealed (`v1.<iv>.<ct>`, key derived with HKDF from `AUTH_SECRET`). Hard-deleted by the cron at `purge_at` = the order's end + 30 days (24 h for a draft that was never locked). |
| D1 `street_orders` | Amounts, hashes, addresses, tx hashes, statuses. No PII. |
| D1 `street_order_events` | Append-only timeline (SQL triggers block UPDATE and DELETE). No PII. |
| Stripe | No UPI ID, no UTR, no shop name. Only `upi_hash`. |

## Stripe ledger

When an order reaches SETTLED, the Worker calls `POST /v1/payment_records/report_payment` once:

| Field | Value |
|---|---|
| `Idempotency-Key` | `street_checkout_settle_<orderId>_<settleTxHash>` (fixed at the first attempt) |
| `amount_requested` | `{currency: "inr", value: <paise>}` |
| `outcome` / `guaranteed.guaranteed_at` | `guaranteed` / the settle block time |
| `initiated_at` | the lock block time |
| `payment_method_details` | `{type: "custom", custom: {display_name: "Anchorium Pulse Crypto-to-UPI (BSC)"}}`, or `custom.type = STRIPE_STREET_PAYMENT_METHOD_TYPE` when that `cpmt_…` id is set |
| `processor_details` | `{type: "custom", custom: {payment_reference: <settleTxHash>}}` |
| `metadata` | `flow: lane1_crypto_to_upi`, `order_id`, `chain: bsc_mainnet`, `token`, `helper_fee_inr`, `upi_hash` |

Stripe refuses timestamps in the future, and a block's timestamp can run a little ahead of real time. So the reported times are `min(block time, when the Worker recorded that step)`, taken from the append-only timeline: never in the future, and identical on every retry, so the same idempotency key always carries the same body. The real block times stay in D1 and on BscScan.

One `stripe_ledger_sync` row per order and kind (`payment` / `refund`) holds the key, a 2-minute lease and the attempt count. If Stripe fails, the on-chain settlement still stands: the row stays `PENDING_RETRY` and the cron retries with backoff (1 min, 2, 4 … up to 6 h). A 4xx that won't change becomes `FAILED` (or after 20 attempts). `report_refund` (`/v1/payment_records/:id/report_refund`) is wired with its own key, but PulseCheckout can't refund a COMPLETED order, so it only runs if a reported payment is ever refunded.

## API (`/api/street-checkout`)

| Route | Auth | |
|---|---|---|
| `GET /config` | — | Contract live?, limits |
| `POST /parse-qr` | — | Parse a QR / UPI ID, quotes in USDT and BNB (works without the contract) |
| `POST /orders` | wallet | Draft + quote + `createOrder` parameters |
| `POST /orders/:id/quote` | traveler | Re-quote an expired draft |
| `POST /orders/:id/verify-lock` | traveler | `{txHash}` of `createOrder` → LOCKED |
| `GET /orders/:id` | — | The order as this wallet may see it |
| `GET /helper/open-orders` · `GET /helper/me` | — · wallet | Open orders (no shop details) · Agent ID, registration, record, owed |
| `POST /orders/:id/reveal-upi` | bonded helper | UPI ID, shop name, deep link |
| `POST /orders/:id/submit-utr` | helper | `{utr}` → `utrHash`; then `{txHash}` of `markPaid` → UPI_PAID |
| `POST /orders/:id/verify-settlement` | — | `{txHash}` of confirm / finalize / resolve → SETTLED → Stripe |
| `POST /orders/:id/sync` | — | `{txHash?}` after cancel / expire / accept / lapse / dispute / resolve |
| `GET /orders/:id/evidence` · `GET /arbiter/disputes` | parties / arbiter | Masked UTR, the shop's answer, timeline, helper record |
| `GET`/`POST /vendor-confirm/:token` | — | The shop's answer |
| `GET /mine` · `GET /claimable?address=` | wallet · — | Orders for `/orders` · pull-payment balances |

Every route is rate limited and returns `{ok, …}` JSON; unexpected errors are logged without secrets and answered 502.

## Limits

₹10 – ₹2,000 per order (frontend and API; ₹10 because the ₹5 minimum fee must stay within the contract's 50 % fee rule), also within the contract's `maxOrderUsdE8` ($25, BNB with 1 % headroom). Helper fee 1–2 % (100–200 bps), at least ₹5. Quote valid 120 s; a lock mined up to 5 minutes later still counts. Helpers have 45 minutes to accept (`acceptBy`), then 15 minutes to pay. Rupee rate from the app's FX source (never the offline fallback); BNB from Chainlink BNB/USD `0x0567…2aeE` (answer > 0, at most 5 minutes old).

## Configuration

| Variable | Where | |
|---|---|---|
| `PULSE_CHECKOUT_ADDRESS` | `wrangler.jsonc` vars | The deployed PulseCheckout. Empty: pages, QR parsing and quotes work; lock / accept say **Needs the PulseCheckout contract** |
| `NEXT_PUBLIC_RPC_URL` | vars (exists) | BNB Smart Chain RPC (the spec's `BSC_RPC_URL`) |
| `STRIPE_SECRET_KEY` | secret (exists) | Test keys only; without it settled orders wait in `PENDING_RETRY` |
| `AUTH_SECRET` | secret (exists) | Sessions and the key for sealed secrets |
| `STRIPE_STREET_PAYMENT_METHOD_TYPE` | optional var | A Custom Payment Method Type `cpmt_…` from the Stripe Dashboard |

Migration: `migrations/0008_street_checkout.sql`. Code: `src/lib/street-checkout-core.ts` (logic, pure), `src/lib/street-checkout.server.ts` (viem + Stripe + prices), `worker/routes/street-checkout.ts`, `src/components/street/*`.

## Tests

- `tests/street-checkout.test.mjs` (node:sqlite with every migration, a fake PulseCheckout, a fake Stripe):
  - QR parsing, caps, fees, quote maths
  - salting, AES-GCM and the no-PII checks on calldata, D1, timeline and Stripe
  - the state graph and 409s
  - the reveal gate
  - lapse, disputes, neutral refund and chain catch-up
  - vendor confirm
  - the Stripe payload, idempotency, `PENDING_RETRY` recovery, FAILED and the future-timestamp case
  - purge, draft expiry, append-only events, gate mode and redeployed contracts
- End to end on a BNB Smart Chain mainnet fork (real Agent ID, USDT and Chainlink contracts), with PulseCheckout deployed on it, the Worker on `wrangler dev`, real SIWE wallets and Stripe test mode:
  - BNB happy path
  - USDT cancel
  - lapse, then a second helper, then dispute, then an arbiter refund
  - finalize after the hour
  - no ruling in 72 h, caught by the cron
  - purge, draft expiry and a ledger retry, which gets the same `pr_…` back

## Where this differs from the brief

- Contract calls use PulseCheckout's real names: `accept`, `markPaid`, `confirm` / `finalize`, `lapse`, `dispute`, `resolve` / `resolveTimeout`, `claim`.
- `utrHash` is salted and bound to the order id. The contract's own example (`keccak256(abi.encode(id, utrDigits))`) could be brute-forced.
- Stripe accepts `custom.display_name` **or** a real `cpmt_…` `custom.type`, not both, and `crypto_upi_bsc` isn't a valid type. Pulse sends the display name, and uses the type only when `STRIPE_STREET_PAYMENT_METHOD_TYPE` is set.
- Stripe calls go through the app's existing fetch-based client (`stripe-client.server.ts`) rather than the Stripe SDK. That is the same Workers-safe `fetch` path, it adds no bundle weight, and it has a 20 s timeout.
- A dispute "strike" is the contract's `lostDisputes` counter on the helper's Agent ID wallet.
