# PulseCheckout contract

`contracts/src/PulseCheckout.sol` · Solidity 0.8.24 · OpenZeppelin 5.1 (`Ownable2Step`, `Pausable`, `ReentrancyGuard`, `SafeERC20`) · BSC mainnet (chain 56) only.

A buyer locks crypto (USDT or BNB) for a vendor who only takes rupees by UPI. A helper, who must hold an Agent ID and has opted in on-chain, locks a bond and pays the vendor from their own bank app. When the buyer confirms, or stays silent until the confirm window ends, both locks are released to the helper. If something goes wrong, the buyer can open a dispute. The arbiter can then only choose between that order's buyer and helper.

**Rupees never touch the contract.** The vendor's UPI ID never goes on-chain. Only `vendorCommit = keccak256(abi.encode(orderSalt, vendorVpaLowercase))` is stored, and the salt stays with the API.

`AgentPayHub.sol` is unchanged and is not deployed in v1.

## Addresses

| What | Address | Checked by |
|---|---|---|
| Agent ID (SPACE ID, soulbound ERC-721) | `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` | `preflight()`: code exists, `balanceOf` and `handleOf` answer |
| USDT (BEP-20, 18 decimals) | `0x55d398326f99059fF775485246999027B3197955` | `preflight()`: 18 decimals, symbol `USDT` |
| Chainlink BNB / USD (8 decimals) | `0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE` | `preflight()`: description `BNB / USD`, price is fresh and between $10 and $100k |
| PulseCheckout | *set on launch day* (`contracts/deployments/56-checkout.json`) | |

Allowed coins: native BNB (`address(0)`) and USDT. USDT is valued at exactly $1. BNB is valued with Chainlink.

## State machine

```mermaid
stateDiagram-v2
    [*] --> OPEN: createOrder (buyer locks amount + fee)
    OPEN --> CANCELLED: cancelOrder (buyer) / expireOrder (anyone, after acceptBy)
    OPEN --> ACCEPTED: accept (registered helper locks bond)
    ACCEPTED --> PAID: markPaid (helper, before payBy, with utrHash)
    ACCEPTED --> OPEN: lapse (after payBy, acceptBy not passed)
    ACCEPTED --> CANCELLED: lapse (after payBy, acceptBy passed)
    PAID --> COMPLETED: confirm (buyer) / finalize (anyone, after confirmBy)
    PAID --> DISPUTED: dispute (buyer, until confirmBy)
    DISPUTED --> COMPLETED: resolve(helperWins = true) (arbiter, until resolveBy)
    DISPUTED --> REFUNDED: resolve(helperWins = false) (arbiter, until resolveBy)
    DISPUTED --> REFUNDED: resolveTimeout (anyone, after resolveBy)
```

Time windows. "At the deadline" means `block.timestamp == deadline`, and each boundary is tested at ±1 second.

| Deadline | Set by | Value | Before or at the deadline | After the deadline |
|---|---|---|---|---|
| `acceptBy` | buyer at `createOrder` | now + 5 min … now + 2 h | `accept` | `expireOrder`; a lapse refunds instead of reopening |
| `payBy` | `accept` | now + `payWindow` (15 min) | `markPaid` | `lapse` |
| `confirmBy` | `markPaid` | now + `confirmWindow` (60 min) | `dispute` | `finalize` (`confirm` is still allowed) |
| `resolveBy` | `dispute` | now + 72 h | `resolve` | `resolveTimeout` |

## Functions

| Function | Who | Requires | Effect |
|---|---|---|---|
| `registerHelper()` | Agent ID holder | not paused, holds an Agent ID, not yet registered | Opts in as a helper. Emits `HelperRegistered(helper, handle)`. |
| `unregisterHelper()` | registered helper | registered | Opts out. Orders already accepted keep working. |
| `createOrder(token, amount, fee, fiatMinor, vendorCommit, acceptBy)` payable | anyone (no Agent ID needed) | not paused; token is BNB or USDT; `amount > 0`; `fiatMinor > 0`; `fee ≤ 50%` of amount; `vendorCommit ≠ 0`; `acceptBy` in [now + 5 min, now + 2 h]; USD value ≤ `maxOrderUsdE8`; BNB price fresh; bond > 0 | Pulls exactly `amount + fee` (BNB as `msg.value`; USDT via `transferFrom`, and the balance change must match exactly). The bond is fixed now: `amount × bondBps / 10000`. Order is **OPEN**. |
| `cancelOrder(id)` | buyer | OPEN | Full refund. Order is **CANCELLED**. |
| `expireOrder(id)` | anyone | OPEN and past `acceptBy` | Full refund to the buyer. Order is **CANCELLED**. |
| `accept(id)` payable | registered helper holding an Agent ID | not paused, OPEN, at or before `acceptBy`, not the buyer, hasn't lapsed this order before | Locks the bond in the order's coin. `payBy = now + payWindow`. Order is **ACCEPTED**. |
| `markPaid(id, utrHash)` | that helper | ACCEPTED, at or before `payBy`, `utrHash ≠ 0` | Stores `utrHash`. The contract treats it as an opaque commitment; the Pulse app sends the salted `keccak256(abi.encode(id, utrDigits, orderSalt))` so a 12-digit UTR can't be brute-forced from the hash ([STREET_CHECKOUT.md](STREET_CHECKOUT.md)). `confirmBy = now + confirmWindow`. Order is **PAID**. |
| `lapse(id)` | anyone | ACCEPTED, past `payBy` | `lapsePenaltyBps` of the bond goes to the buyer and the rest back to the helper. The helper may not accept this order again. Order goes back to **OPEN** if `acceptBy` hasn't passed; otherwise the buyer is refunded and it is **CANCELLED**. |
| `confirm(id)` | buyer | PAID | Helper receives `amount + fee + bond`. `completedCount + 1`. Order is **COMPLETED**. |
| `finalize(id)` | anyone | PAID, past `confirmBy` | Same payout as `confirm`. |
| `dispute(id)` | buyer | PAID, at or before `confirmBy` | `resolveBy = now + 72 h`. Order is **DISPUTED**. |
| `resolve(id, helperWins)` | arbiter | DISPUTED, at or before `resolveBy` | If `helperWins`: helper receives `amount + fee + bond`, order is **COMPLETED** and `completedCount + 1`. Otherwise: buyer receives `amount + fee + bond`, order is **REFUNDED** and `lostDisputes + 1`. |
| `resolveTimeout(id)` | anyone | DISPUTED, past `resolveBy` | Neutral outcome: the buyer gets `amount + fee` back and the helper gets the bond back. Order is **REFUNDED**. |
| `claim(token)` | anyone owed a payout | `owed[token][msg.sender] > 0` | Pays the caller what an earlier push couldn't deliver (see "Deferred payouts"). |

**Owner-only, bounded, and each emits an event:** `setBondBps`, `setPayWindow`, `setConfirmWindow`, `setLapsePenaltyBps`, `setMaxOrderUsdE8`, `setMaxStaleness`, `setArbiter`, `pause`, `unpause`. Ownership moves in two steps (`transferOwnership`, then `acceptOwnership`).

**Views:**
- `getOrder(id)`
- `helperStats(addr)` → `(registered, completedCount, lostDisputes, handle)`
- `stats()` → `(orders, completed, uniqueBuyers, uniqueHelpers, volumeUsdE8)`
- `quoteUsdValueE8(token, amount)`
- `totalLocked(token)`, `owed(token, addr)`, `lapsedBy(id, helper)`, and each parameter

`uniqueHelpers` counts helpers with at least one completed order. `volumeUsdE8` adds the USD value of `amount`, measured at creation, for completed orders.

### Parameters

| Parameter | Default (deploy) | Hard bounds |
|---|---|---|
| `bondBps` | 10000 (the bond equals 100% of the amount) | 2000 – 10000 |
| `payWindow` | 15 min | 5 – 60 min |
| `confirmWindow` | 60 min | 15 min – 24 h |
| `lapsePenaltyBps` | 1000 (10% of the bond) | 0 – 2000 |
| `maxOrderUsdE8` | $25 (≈ ₹2,000) | > 0 and ≤ $200 |
| `maxStaleness` | 5 min | 1 min – 24 h |
| `arbiter` | team address (constructor) | non-zero; only the owner can change it |
| fee cap (constant) | 50% of `amount` | fixed in code (`MAX_FEE_BPS = 5000`) |
| dispute window (constant) | 72 h | fixed in code |

**Why 5 minutes of staleness.** Chainlink BNB/USD on BSC updates about every 30 seconds. On 2026-12-03, 40 consecutive rounds had gaps of 11–35 seconds. Five minutes is about 9× the worst gap observed. A stale price blocks **only new BNB orders**: USDT orders (the default) need no price, and every exit path ignores the oracle. The ₹5 minimum fee is enforced in the app only, because the contract has no rupee price.

## Events

Every state change emits an event with the order id indexed. Buyer and helper are indexed where they exist: `OrderCreated` indexes the token instead, because there is no helper yet.

| Event | Emitted by |
|---|---|
| `HelperRegistered(helper indexed, handle)` | `registerHelper` |
| `HelperUnregistered(helper indexed)` | `unregisterHelper` |
| `OrderCreated(id, buyer, token [indexed], amount, fee, bond, fiatMinor, vendorCommit, acceptBy)` | `createOrder` |
| `OrderAccepted(id, buyer, helper [indexed], bond, payBy)` | `accept` |
| `OrderPaid(id, buyer, helper [indexed], utrHash, confirmBy)` | `markPaid` |
| `OrderLapsed(id, buyer, helper [indexed], penalty, reopened)` | `lapse` |
| `OrderCancelled(id, buyer, helper [indexed], reason)` (`BUYER` / `EXPIRED` / `LAPSED`) | `cancelOrder`, `expireOrder`, `lapse` (only when it refunds) |
| `OrderDisputed(id, buyer, helper [indexed], resolveBy)` | `dispute` |
| `OrderCompleted(id, buyer, helper [indexed], payout, by)` (`BUYER_CONFIRM` / `FINALIZE` / `ARBITER`) | `confirm`, `finalize`, `resolve(true)` |
| `OrderRefunded(id, buyer, helper [indexed], toBuyer, byArbiter)` | `resolve(false)`, `resolveTimeout` |
| `PayoutDeferred(token, to [indexed], amount)` | any payout that couldn't be pushed |
| `Claimed(token, to [indexed], amount)` | `claim` |
| `BondBpsUpdated`, `PayWindowUpdated`, `ConfirmWindowUpdated`, `LapsePenaltyBpsUpdated`, `MaxOrderUsdUpdated`, `MaxStalenessUpdated`, `ArbiterUpdated` | owner setters and the constructor |

## Errors

| Error | Raised when |
|---|---|
| `InvalidAddress` | a constructor address has no code, or the arbiter is zero |
| `NotAgentIdHolder` | the caller holds no Agent ID |
| `AlreadyRegistered` / `NotRegistered` | registering twice, or acting as an unregistered helper |
| `TokenNotAllowed` | the token is neither BNB nor USDT |
| `InvalidAmount` | the amount or `fiatMinor` is zero, the bond would be zero, or the balance change doesn't match (fee-on-transfer token) |
| `InvalidFee` | the fee is more than 50% of the amount |
| `InvalidCommit` / `InvalidUtr` | a zero `vendorCommit` or `utrHash` |
| `InvalidDeadline` | `acceptBy` is outside [now + 5 min, now + 2 h] |
| `WrongMsgValue` | the BNB sent doesn't match what's required, or BNB was sent with a USDT call |
| `PriceUnavailable` | the BNB price is stale, broken or non-positive, or the amount is worth less than 1e-8 USD |
| `OrderTooLarge(usdE8, maxUsdE8)` | the order is over the cap |
| `WrongStatus(actual)` | the action isn't allowed in the order's current state |
| `NotBuyer` / `NotHelper` / `NotArbiter` | the wrong party called |
| `SelfAccept` / `LapsedBefore` | a buyer accepting their own order, or a helper re-accepting an order they let lapse |
| `TooEarly` / `TooLate` | outside the function's time window |
| `OutOfBounds` | a parameter is outside its hard bounds |
| `NothingOwed` / `TransferFailed` | `claim` with nothing owed, or the claimant still rejects BNB |

## Money rules

- **No sweep, no withdraw, no upgrade.** No function moves funds except the order transitions above and `claim`, which only pays `msg.sender` what it is owed.
- **The arbiter is narrow.** It can act only on DISPUTED orders, only until `resolveBy`, and can only pay that order's buyer or helper. After `resolveBy`, anyone can trigger the neutral refund, so an absent arbiter can't freeze funds.
- **Pausing is narrow.** It stops `createOrder`, `accept` and `registerHelper` only. Every exit path works while paused: `cancelOrder`, `expireOrder`, `markPaid`, `lapse`, `confirm`, `finalize`, `dispute`, `resolve`, `resolveTimeout` and `claim`.
- **The only fee is the buyer's fee to the helper.** The protocol takes nothing.
- **Solvency.** `totalLocked[token]` tracks everything held. The invariant `balance(token) ≥ totalLocked[token]` holds; it is `==` unless someone sends USDT directly. Plain BNB transfers are rejected, because there is no `receive()`.
- **Each order pays out exactly once.** The order's status moves to a terminal state before any transfer, and every function that moves funds is `nonReentrant`.

### Deferred payouts (`owed` / `claim`)

A payout to a buyer or helper is **pushed**:
- BNB is sent with a 100,000 gas stipend, through an assembly `call` that copies no return data.
- USDT is sent with a `transfer` that returns false instead of reverting.

If the push fails, the amount stays locked and is credited to `owed[token][to]`, with a `PayoutDeferred` event. The recipient withdraws it later with `claim(token)`. This means one party can never freeze the other's funds. For example, a buyer contract that rejects BNB, burns gas, or returns a huge payload cannot block `lapse` and trap the helper's bond. Each case is tested in `CheckoutHostileRecipientTest`. The web app shows a "Claim your funds" banner on `/o/[id]` and `/orders` when `owed` is non-zero.

## Threat table

What each party could try against the others, and what stops it.

| Attacker | Attack | What stops it |
|---|---|---|
| Buyer | Says "not paid" after the helper paid | Dispute → arbiter reviews the UTR, the vendor's answer and the timeline. The bond only goes to the buyer if the arbiter rules for them. A buyer who loses a dispute gains nothing. |
| Buyer | Disputes everything to delay helpers | Allowed only inside the confirm window, with funds frozen at most 72 h. The arbiter can rule early, and the timeout is neutral (the helper gets the bond back). Repeat offenders are visible on-chain by buyer address. |
| Buyer | Cancels after a helper has paid the vendor | Impossible: `cancelOrder` works only while OPEN, and a helper is only sent the vendor details after `accept`, at which point the order is no longer OPEN. |
| Buyer | Freezes the helper's bond with a contract that rejects or burns gas or return-bombs | 100k gas stipend, no return-data copy, and a deferred `owed` credit. The helper is paid; the buyer claims later. |
| Buyer | Inflates the order with a fake vendor | Their own money is locked. The cap of $25 per order limits damage. `vendorCommit` binds the order to one UPI ID, so the API can't swap vendors after the fact. |
| Helper | Accepts and never pays | `lapse` after `payBy`: 10% of the bond goes to the buyer, and the order reopens for another helper. That helper can't re-accept the same order. |
| Helper | Marks paid without paying the vendor | The buyer disputes, the arbiter rules for the buyer, and the buyer receives the whole bond (100% of the amount) plus a full refund. `lostDisputes + 1` stays tied to the helper's soulbound Agent ID. |
| Helper | Front-runs another helper's accept | Harmless: the first `accept` wins and the second reverts with `WrongStatus(ACCEPTED)`. The loser pays only gas. |
| Helper | Fake reputation by trading with themselves | `SelfAccept` blocks same-address trades. A two-wallet wash trade costs gas and fees, and reputation is tied to the Agent ID, which can't be transferred. |
| Arbiter | Steals disputed funds | Can only pay that order's buyer or helper. There is no address parameter. |
| Arbiter | Touches non-disputed orders | `resolve` requires DISPUTED. |
| Arbiter | Disappears | After 72 h anyone calls `resolveTimeout` (neutral refund). |
| Owner | Drains funds | There is no function for it. The setters only change bounded parameters for new actions; the bond is fixed at creation. |
| Owner | Pauses to trap funds | Pause blocks only new orders, accepts and registrations. Every exit path works while paused. |
| Owner | Sets hostile parameters | Hard bounds: bond 20–100%, pay window 5–60 min, confirm window 15 min–24 h, lapse penalty ≤ 20%, cap ≤ $200. Each change emits an event. |
| Anyone | Reentrancy | Every function that moves funds is `nonReentrant` and follows checks-effects-interactions. Tested with a buyer that reenters during a payout. |
| Anyone | Fee-on-transfer or deflationary token | Only BNB and USDT are allowed, and the exact balance change is checked anyway (tested with a 1% fee token). |
| Oracle | Stale, zero, future or broken price | `createOrder` fails closed for BNB (`PriceUnavailable`). Orders already open are unaffected, because no exit path reads the price. |
| Vendor | — | The vendor isn't on-chain and can't act. Their optional "received?" answer is off-chain evidence for the arbiter and never moves money. |

**Not covered on-chain (honest limits).**
- The contract can't verify that a UPI payment happened. `utrHash` is a commitment, not a proof. The arbiter is the team in v1; the roadmap is a zkTLS proof of the UPI payment in place of the arbiter.
- The contract is unaudited. Small amounts only.

## Gas (Foundry gas report, median)

| Call | Gas | At 0.05 gwei and BNB = $557 (2026-12-03) |
|---|---|---|
| `createOrder` (USDT, first order for this buyer) | ~322k | ≈ $0.009 |
| `accept` | ~101k | ≈ $0.003 |
| `markPaid` | ~62k | ≈ $0.002 |
| `confirm` / `finalize` | ~142k | ≈ $0.004 |
| `cancelOrder` / `expireOrder` | ~41k / ~63k | < $0.002 |
| `lapse` | ~108k | ≈ $0.003 |
| `dispute` / `resolve` / `resolveTimeout` | ~39k / ~77–144k / ~55k | < $0.004 |
| `registerHelper` | ~58k | ≈ $0.002 |
| Deploy | ~3.33M | ≈ 0.00017 BNB ≈ $0.09 |

USDT also needs one `approve` before `createOrder`, and before `accept` for a helper. The snapshot is in `contracts/.gas-snapshot`, and CI fails if it drifts.

## Tests

`forge test` runs 228 tests:

| Suite | What it covers |
|---|---|
| `test/checkout/Create.t.sol` | constructor, helper registry, `createOrder` (every revert, the cap, the fee cap at 50% and 50% + 1 wei, the oracle failure modes, the fee-on-transfer token), cancel, expire |
| `test/checkout/Flow.t.sol` | accept, markPaid, lapse, confirm, finalize, dispute, resolve, resolveTimeout, each boundary at ±1 s, works-while-paused, hostile recipients (reject, gas burn, return bomb, reentrancy) |
| `test/checkout/Admin.t.sol` | every setter's bounds and owner-only access, two-step ownership, the owner can't touch funds; fuzz tests for value conservation across amounts, bond bps, windows, fees and clock jumps |
| `test/invariant/CheckoutSolvency.invariant.t.sol` | random sequences of every action in BNB and USDT: balance equals `totalLocked`, `totalLocked` equals the sum of live orders, no value is created or lost, no order pays out twice |
| `test/fork/CheckoutFork.t.sol` | real BSC mainnet Agent ID, USDT and Chainlink. Two real Agent ID holders are found from recent mint events, so no address is committed, and are impersonated as helpers. A fresh EOA is the buyer. Covers happy path (BNB and USDT), cancel, expire, lapse then a second helper, dispute both ways, timeout, two helpers racing, and the deploy `preflight()`. Needs `BSC_RPC_URL`. |

```bash
cd contracts
forge test                                                          # everything except fork
BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-path "test/fork/CheckoutFork*" -vv
forge snapshot --no-match-path "test/fork/*" --no-match-test testFuzz --check
```

## Deploy (a human signs; no key ever leaves the Foundry keystore)

```bash
cd contracts
# Dry run against mainnet: runs preflight(), prints gas and the cost in BNB / USD (and ₹ if INR_PER_USD_E2 is set)
ARBITER_ADDRESS=0x<team arbiter> INR_PER_USD_E2=<e.g. 8840> \
  forge script script/DeployCheckout.s.sol --rpc-url bsc --account deployer --sender 0x<deployer>
# Broadcast + verify on BscScan (writes deployments/56-checkout.json)
ARBITER_ADDRESS=0x<team arbiter> \
  forge script script/DeployCheckout.s.sol --rpc-url bsc --account deployer --sender 0x<deployer> --broadcast --verify
```

`docs/LAUNCH_CHECKOUT.md` has the full launch-day sequence.
