"use client";

import { CopyButton, Pill } from "./ui";

/** Stripe's public test cards (test mode only: no real money moves). https://docs.stripe.com/testing */
export const TEST_CARDS = [
  { number: "4242 4242 4242 4242", what: "Succeeds" },
  { number: "4000 0027 6000 3184", what: "Asks for 3D Secure, then succeeds" },
  { number: "4000 0000 0000 9995", what: "Declined (insufficient funds)" },
];

/** Shown next to every "Pay by card" button while Stripe runs in test mode. */
export function TestCardHint() {
  return (
    <div className="space-y-2 rounded-xl border border-amber-300/30 bg-amber-300/[0.07] p-3 text-sm text-amber-100" data-testid="test-card-hint">
      <p>
        <Pill tone="amber">Test mode</Pill> <span className="ml-1">No real money moves. Use any future expiry, any CVC and any postcode.</span>
      </p>
      <ul className="space-y-1">
        {TEST_CARDS.map((c) => (
          <li key={c.number} className="flex flex-wrap items-center gap-2">
            <span className="tabular font-mono text-mist-50">{c.number}</span>
            <span className="text-xs text-mist-400">{c.what}</span>
            <CopyButton text={c.number.replace(/ /g, "")} label="Copy" />
          </li>
        ))}
      </ul>
    </div>
  );
}
