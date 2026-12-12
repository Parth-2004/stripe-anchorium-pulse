import { decodeErrorResult, parseAbi, type Hex } from "viem";
import { agentPayHubAbi } from "./abi";
import { pulseCheckoutAbi } from "./pulse-checkout-abi";

/** OpenZeppelin v5 token errors, bubbled up by SafeERC20 (mock USDT). Mainnet USDT reverts with strings. */
const tokenErrorsAbi = parseAbi([
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
]);

// PulseCheckout (Street Checkout) errors too; errors with the same signature as the hub's decode the same either way.
const decodeAbi = [...agentPayHubAbi, ...pulseCheckoutAbi.filter((x) => x.type === "error"), ...tokenErrorsAbi];

const MESSAGES: Record<string, string> = {
  NotAgentIdHolder: "This wallet doesn't hold an Agent ID. Every Anchorium Pulse action needs one.",
  RecipientNotHolder: "The recipient doesn't have an Agent ID yet. Send them the /start link so they can claim one.",
  ProfileNotActive: "This person hasn't turned on payments yet. Send them your invite link.",
  SelfPayment: "You can't pay yourself.",
  AlreadyActive: "Your profile is already active.",
  NotActive: "Your profile is already inactive.",
  InvalidAmount: "Enter an amount above zero.",
  TokenNotAllowed: "That token isn't enabled on this hub.",
  FiatNotAllowed: "That currency label isn't enabled on this hub.",
  MemoTooLong: "The memo is too long (64 bytes max).",
  WrongMsgValue: "The attached native amount doesn't match the payment amount.",
  InvalidDeadline: "The deadline is out of range (escrow: 1 hour to 90 days, split: 1 hour to 30 days).",
  InvalidShares: "A split needs between 2 and 50 people.",
  EscrowNotOpen: "This escrow is no longer open.",
  NotPayer: "Only the payer can release this escrow.",
  NotPayee: "Only the payee can cancel this escrow.",
  EscrowNotExpired: "This escrow hasn't expired yet.",
  SplitNotOpen: "This split bill is closed.",
  SplitExpired: "This split bill has expired.",
  SplitFull: "Every share of this split has been paid.",
  AlreadyPaidShare: "You've already paid your share.",
  NotCreator: "Only the creator can close this split early.",
  EnforcedPause: "New payments are paused right now. Escrow exits still work.",
  TransferFailed: "The native transfer failed.",
  SafeERC20FailedOperation: "The token transfer failed. Check your USDT balance and approval.",
  ReentrancyGuardReentrantCall: "Reentrant call blocked.",
  DirectTransferNotAllowed: "Direct transfers to the hub aren't allowed.",
  ERC20InsufficientBalance: "Not enough USDT in this wallet.",
  ERC20InsufficientAllowance: "The USDT approval is too low. Approve the exact amount first.",
  // PulseCheckout (Street Checkout)
  WrongStatus: "This street order has already moved on. Refresh to see where it is.",
  TooEarly: "It's too early for that: the window for this step hasn't ended yet.",
  TooLate: "Too late: the window for this step has closed.",
  NotBuyer: "Only the traveler who locked this order can do that.",
  NotHelper: "Only the helper who accepted this order can do that.",
  NotRegistered: "Register as a helper first (one transaction, needs an Agent ID).",
  AlreadyRegistered: "This wallet is already registered as a helper.",
  SelfAccept: "You can't accept your own order.",
  LapsedBefore: "You let this order lapse once, so you can't accept it again.",
  OrderTooLarge: "This order is over the contract's limit per order. Try a smaller amount.",
  PriceUnavailable: "The live BNB price is unavailable right now. Pay in USDT, or try again shortly.",
  InvalidFee: "The helper fee can't be more than half the amount.",
  InvalidCommit: "The shop's UPI commitment is missing.",
  InvalidUtr: "The UTR hash is missing.",
  NotArbiter: "Only the PulseCheckout arbiter can settle disputes.",
  NothingOwed: "Nothing to claim for this coin.",
};

type ErrorLike = { name?: unknown; code?: unknown; data?: unknown; cause?: unknown; shortMessage?: unknown; message?: unknown };

function chain(error: unknown): ErrorLike[] {
  const out: ErrorLike[] = [];
  let current: unknown = error;
  for (let i = 0; i < 12 && current && typeof current === "object"; i++) {
    out.push(current as ErrorLike);
    current = (current as ErrorLike).cause;
  }
  return out;
}

function findRevertData(error: unknown): Hex | null {
  for (const e of chain(error)) {
    const d = e.data;
    if (typeof d === "string" && /^0x[0-9a-fA-F]{8,}$/.test(d)) return d as Hex;
    if (d && typeof d === "object" && typeof (d as { data?: unknown }).data === "string") {
      const inner = (d as { data: string }).data;
      if (/^0x[0-9a-fA-F]{8,}$/.test(inner)) return inner as Hex;
    }
  }
  return null;
}

/** Decoded custom error name (e.g. "ProfileNotActive"), if the revert data matches the hub or token ABI. */
export function revertErrorName(error: unknown): string | null {
  const data = findRevertData(error);
  if (!data) return null;
  try {
    return decodeErrorResult({ abi: decodeAbi, data }).errorName;
  } catch {
    return null;
  }
}

export function isUserRejection(error: unknown): boolean {
  return chain(error).some(
    (e) =>
      e.code === 4001 ||
      e.name === "UserRejectedRequestError" ||
      (typeof e.message === "string" && /user (rejected|denied)/i.test(e.message)),
  );
}

/** A short, human message for any wallet / RPC / revert error. */
export function describeTxError(error: unknown): string {
  if (isUserRejection(error)) return "You cancelled the request in your wallet. Nothing was sent.";
  const text = chain(error)
    .map((e) => [e.shortMessage, e.message, e.name].filter((v) => typeof v === "string").join(" "))
    .join(" ");
  if (/insufficient funds|exceeds (the )?balance|gas required exceeds/i.test(text)) {
    return "Not enough coins in this wallet for the amount plus the network fee. Add a little, then try again.";
  }
  if (/timeout|timed out|took too long|failed to fetch|network error|HTTP request failed/i.test(text) && !findRevertData(error)) {
    return "The network didn't answer in time. We retried a backup connection; please try again. If you already signed, check your wallet's activity before resending.";
  }
  if (/nonce too low|already known|replacement transaction underpriced/i.test(text)) {
    return "Your wallet already has this transaction pending. Wait for it to confirm, then refresh.";
  }
  const data = findRevertData(error);
  if (data) {
    try {
      // viem also decodes the built-in Error(string) / Panic(uint256), which the ABI-derived type omits.
      const decoded = decodeErrorResult({ abi: decodeAbi, data }) as { errorName: string; args?: readonly unknown[] };
      if (decoded.errorName === "Error" && typeof decoded.args?.[0] === "string") return decoded.args[0];
      return MESSAGES[decoded.errorName] ?? `The contract rejected this: ${decoded.errorName}.`;
    } catch {
      /* fall through */
    }
  }
  for (const e of chain(error)) {
    if (typeof e.shortMessage === "string" && e.shortMessage) return e.shortMessage;
  }
  if (error instanceof Error && error.message) return error.message.split("\n")[0];
  return "Something went wrong. Please try again.";
}
