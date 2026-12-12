"use client";

import { useQuery } from "@tanstack/react-query";
import { BadgeCheck, CreditCard, LoaderCircle, Wallet, Zap } from "lucide-react";
import type { ReactNode } from "react";
import { COINS, COIN_META, type Coin } from "@/lib/coins";
import { FIAT_META, formatUsd, sanitizeAmountInput, type Fiat } from "@/lib/fiat";
import { shortAddress, utf8Bytes } from "@/lib/format";
import { useChainHealth, useCoins, useMe, useSelfAccount, type CoinStatus, type Quote, type RecipientState } from "@/lib/hooks";
import { useApp } from "./app-context";
import { usePrefs } from "./prefs";
import { useUi } from "./providers";
import { Button, Field, Pill, Segmented, cx, inputClass } from "./ui";
import { GetAgentIdCard } from "./agent-id-claim";
import { SwitchChainButton } from "./wallet-button";

export function FiatSegmented({ className }: { className?: string }) {
  const { fiat, setFiat } = usePrefs();
  return (
    <Segmented
      label="Fiat currency"
      value={fiat}
      onChange={setFiat}
      className={className}
      options={[
        { value: "INR", label: "₹ INR" },
        { value: "USD", label: "$ USD" },
        { value: "EUR", label: "€ EUR" },
      ]}
    />
  );
}

/** "$59,706" for a coin's USD price ("$1.00" pegs, small coins with cents). */
function priceText(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd) || usd <= 0) return null;
  return usd >= 1000 ? `$${Math.round(usd).toLocaleString("en-US")}` : formatUsd(usd);
}

/** Badge for a coin the hub hasn't allowlisted yet: it quotes, but paying would revert until setTokenAllowed. */
export function QuoteReadyBadge() {
  return <Pill tone="amber">Quote Ready (Enable on Hub)</Pill>;
}

/** The optional Card (Stripe) tile beside the coins (Instant Pay only). While it is active no coin is selected. */
export type CardTile = { active: boolean; onSelect: () => void; testMode: boolean };

/**
 * The settlement coins on this chain as a selector grid (mainnet: BNB and USDT), with the selected coin's name, live
 * price and hub status underneath. Coins the hub hasn't allowlisted carry an amber dot. With `card`, a Card (Stripe)
 * tile joins the same radio group.
 */
export function CoinPicker({
  value,
  onChange,
  label = "Settlement coin",
  className,
  card,
}: {
  value: Coin;
  onChange: (coin: Coin) => void;
  label?: string;
  className?: string;
  card?: CardTile;
}) {
  const { cfg } = useApp();
  const coins = useCoins();
  const status = new Map<Coin, CoinStatus>((coins.data ?? []).map((c) => [c.coin, c]));
  // Only coins that exist on this chain (mainnet: BNB and USDT).
  const offered = COINS.filter((c) => !!cfg.tokens[c]);
  const selected = status.get(value);
  const notEnabled = selected?.allowed === false;
  const notDeployed = !!selected && !selected.address;
  return (
    <div className={className}>
      <div role="radiogroup" aria-label={label} className="grid grid-cols-[repeat(auto-fill,minmax(4.25rem,1fr))] gap-1.5" data-testid="coin-picker">
        {offered.map((coin) => {
          const meta = COIN_META[coin];
          const st = status.get(coin);
          const active = !card?.active && coin === value;
          const off = st?.allowed === false || (!!st && !st.address);
          return (
            <button
              key={coin}
              type="button"
              role="radio"
              aria-checked={active}
              data-coin={coin}
              onClick={() => onChange(coin)}
              title={`${meta.name}${off ? " · Quote Ready (Enable on Hub)" : ""}`}
              className={cx(
                "relative flex h-12 flex-col items-center justify-center gap-0.5 rounded-xl border text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pulse-300/60",
                active ? "border-pulse-400/60 bg-pulse-400/[0.07] text-mist-50" : "border-white/[0.08] bg-ink-950 text-mist-300 hover:border-white/20 hover:text-mist-50",
              )}
            >
              {coin === "NATIVE" ? (
                <Zap className={cx("size-3.5", active ? "text-pulse-300" : "text-mist-400")} strokeWidth={1.75} aria-hidden />
              ) : (
                <span aria-hidden className={cx("text-sm leading-none", active ? "text-pulse-300" : "text-mist-400")}>
                  {meta.glyph}
                </span>
              )}
              <span className="leading-none">{meta.short}</span>
              {off ? <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-ember-400" aria-hidden /> : null}
            </button>
          );
        })}
        {card ? (
          <button
            type="button"
            role="radio"
            aria-checked={card.active}
            data-coin="CARD"
            onClick={card.onSelect}
            title="Card · Stripe Checkout"
            className={cx(
              "relative flex h-12 flex-col items-center justify-center gap-0.5 rounded-xl border text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pulse-300/60",
              card.active ? "border-pulse-400/60 bg-pulse-400/[0.07] text-mist-50" : "border-white/[0.08] bg-ink-950 text-mist-300 hover:border-white/20 hover:text-mist-50",
            )}
          >
            <CreditCard className={cx("size-3.5", card.active ? "text-pulse-300" : "text-mist-400")} strokeWidth={1.75} aria-hidden />
            <span className="leading-none">Card</span>
          </button>
        ) : null}
      </div>
      {card?.active ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-mist-400" data-testid="coin-caption">
          <span className="text-mist-200">Card · Stripe Checkout</span>
          <span>· Visa, Mastercard, Apple Pay, Google Pay</span>
          {card.testMode ? <Pill tone="amber">Test mode</Pill> : null}
        </div>
      ) : (
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-mist-400" data-testid="coin-caption">
        <span className="text-mist-200">{COIN_META[value].name}</span>
        {selected?.fallback && !COIN_META[value].stable ? (
          <span className="text-ember-200">· Price unavailable, try again</span>
        ) : priceText(selected?.usdPrice ?? null) ? (
          <span className="tabular">· {priceText(selected?.usdPrice ?? null)}</span>
        ) : null}
        {notEnabled || notDeployed ? <QuoteReadyBadge /> : null}
      </div>
      )}
    </div>
  );
}

/**
 * Fiat label + settlement coin for the New Payment composer. With `card` (Instant Pay only, when Stripe is on) a
 * Card tile sits beside the coins; picking a coin switches back to the on-chain rail.
 */
export function FiatAssetBar({ card }: { card?: { active: boolean; set: (on: boolean) => void; testMode: boolean } }) {
  const { asset, setAsset } = usePrefs();
  return (
    <div className="space-y-2">
      <FiatSegmented />
      <CoinPicker
        value={asset}
        onChange={(coin) => {
          setAsset(coin);
          card?.set(false);
        }}
        label="Pay with"
        card={card ? { active: card.active, onSelect: () => card.set(true), testMode: card.testMode } : undefined}
      />
    </div>
  );
}

export function RecipientField({
  id,
  label = "Recipient",
  value,
  onChange,
  state,
  escrow,
}: {
  id: string;
  label?: string;
  value: string;
  onChange: (v: string) => void;
  state: RecipientState;
  escrow?: boolean;
}) {
  let hint: ReactNode;
  switch (state.status) {
    case "empty":
      hint = escrow
        ? "Their .ai name (they must have turned on payments) or their wallet address."
        : "Their .ai name (they must have turned on payments), or their wallet address.";
      break;
    case "loading":
      hint = (
        <span className="inline-flex items-center gap-1.5">
          <LoaderCircle className="size-3 animate-spin" aria-hidden /> Checking…
        </span>
      );
      break;
    case "invalid":
    case "error":
      hint = <span className="text-rose-300">{state.message}</span>;
      break;
    case "inactive":
      hint = <span className="text-ember-200">This Agent ID has not activated an Anchorium Pulse profile.</span>;
      break;
    case "ok":
      hint = state.active ? (
        <span className="inline-flex flex-wrap items-center gap-1.5 text-pulse-200">
          <BadgeCheck className="size-3.5" aria-hidden />
          <b className="font-semibold">{state.handle ? `${state.handle}.ai` : shortAddress(state.address)}</b>· Verified Agent ID · Trust
          score {state.trust}
        </span>
      ) : (
        <span>
          Payee {shortAddress(state.address)} hasn&apos;t activated a profile. That&apos;s fine for escrow; the contract checks they hold an Agent
          ID.
        </span>
      );
      break;
  }
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <input
        id={id}
        className={cx(inputClass, state.status === "ok" && "border-pulse-400/40")}
        placeholder="name.ai or 0x…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
    </Field>
  );
}

export function QuoteLine({ quote, isFetching, error }: { quote?: Quote; isFetching: boolean; error: Error | null }) {
  if (error) return <p className="text-xs text-rose-300">{error.message}</p>;
  if (!quote) return <p className="text-xs text-mist-500">{isFetching ? "Fetching live rate…" : "Enter an amount to see the live conversion."}</p>;
  const coinPrice = !COIN_META[quote.token]?.stable ? priceText(quote.rates.coinUsd) : null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-mist-400" data-testid="quote-line">
      <span className="tabular text-sm font-medium text-mist-100">
        {quote.fiatAmountFormatted} ≈ {quote.tokenAmountFormatted}
      </span>
      <span>· {quote.usdValueFormatted}</span>
      {quote.fiat !== "USD" ? (
        <span>
          · 1 USD = {FIAT_META[quote.fiat].symbol}
          {quote.rates.fiatPerUsd.toFixed(quote.fiat === "EUR" ? 4 : 2)}
        </span>
      ) : null}
      {coinPrice ? (
        <span className="tabular">
          · 1 {quote.tokenSymbol} = {coinPrice}
        </span>
      ) : null}
      {quote.rates.priceSource ? (
        <span title="Where the price comes from and when it was read; it refreshes every 30 s">
          · {quote.rates.priceSource}
          {quote.rates.fetchedAt ? `, ${new Date(quote.rates.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
        </span>
      ) : null}
      {quote.rates.fallback ? <span className="text-ember-200">· offline fallback rate</span> : null}
      {quote.tokenAllowed === false ? <QuoteReadyBadge /> : null}
      {isFetching ? <LoaderCircle className="size-3 animate-spin" aria-label="Refreshing rate" /> : null}
    </div>
  );
}

export function AmountField({
  id,
  label = "Amount",
  value,
  onChange,
  fiat,
  children,
}: {
  id: string;
  label?: string;
  value: string;
  onChange: (v: string) => void;
  fiat: Fiat;
  children?: ReactNode;
}) {
  const meta = FIAT_META[fiat];
  return (
    <Field label={label} htmlFor={id}>
      <div className="flex items-center rounded-xl border border-white/[0.12] bg-ink-950 transition-colors duration-150 hover:border-white/20 focus-within:border-pulse-400/70 focus-within:ring-2 focus-within:ring-pulse-400/15">
        <span className="pl-3.5 text-2xl font-normal text-mist-400" aria-hidden>
          {meta.symbol}
        </span>
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          className="tabular w-full min-w-0 bg-transparent px-2 py-2.5 text-[28px] font-semibold tracking-tight text-mist-50 outline-none placeholder:text-mist-500"
          placeholder="0"
          value={value}
          onChange={(e) => onChange(sanitizeAmountInput(e.target.value))}
          aria-describedby={`${id}-quote`}
        />
        <span className="pr-3.5 text-sm font-medium text-mist-400">{fiat}</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {meta.presets.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => onChange(String(p))}
            className={cx(
              "tabular h-7 rounded-lg border px-2.5 text-xs font-medium transition-colors",
              value === String(p) ? "border-pulse-400/50 bg-pulse-400/[0.08] text-pulse-200" : "border-white/[0.12] text-mist-300 hover:border-white/20 hover:text-mist-50",
            )}
          >
            {meta.symbol}
            {p.toLocaleString(meta.locale)}
          </button>
        ))}
      </div>
      <div id={`${id}-quote`} className="mt-2">
        {children}
      </div>
    </Field>
  );
}

export function MemoField({ id, value, onChange, placeholder = "What's it for? (optional)" }: { id: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const bytes = utf8Bytes(value);
  return (
    <Field
      label="Memo"
      htmlFor={id}
      aside={<span className={cx("tabular text-xs", bytes > 64 ? "text-rose-300" : "text-mist-500")}>{bytes}/64 bytes</span>}
      hint={bytes > 64 ? <span className="text-rose-300">Memos are stored on-chain and limited to 64 bytes.</span> : undefined}
    >
      <input id={id} className={inputClass} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" />
    </Field>
  );
}

/**
 * Wraps a primary action: asks to connect, switch network, or explains the Agent ID requirement first.
 * Copy-CLI buttons stay outside the gate so agents can always get the command.
 */
export function ActionGate({ children }: { children: ReactNode }) {
  const { cfg } = useApp();
  const me = useMe();
  const self = useSelfAccount();
  const health = useChainHealth();
  const { openConnect } = useUi();
  if (!cfg.hub && ((process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") || cfg.mode !== "local")) {
    // Before the contract is set on a deployed build: nothing to send to yet.
    return (
      <div className="space-y-1.5">
        <Button size="lg" className="w-full" disabled>
          Needs the AgentPayHub contract
        </Button>
        <p className="text-xs text-mist-500">The contract isn&apos;t deployed yet. Instant Pay works now: it pays any wallet directly.</p>
      </div>
    );
  }
  if (!cfg.hub || (health.data && (!health.data.reachable || !health.data.hubDeployed))) {
    return (
      <Button size="lg" className="w-full" disabled>
        {!(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") && cfg.mode === "local" ? "Local chain not ready" : "Network unavailable, try again shortly"}
      </Button>
    );
  }
  if (!me.isConnected) {
    return (
      <Button size="lg" className="w-full" onClick={openConnect}>
        <Wallet className="size-5" aria-hidden /> Connect wallet to continue
      </Button>
    );
  }
  if (me.wrongChain) return <SwitchChainButton size="lg" className="w-full" />;
  if (self.data && !self.data.holder) {
    return !(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") && cfg.mode === "local" ? (
      <div className="rounded-xl border border-rose-400/30 bg-rose-500/[0.08] p-4 text-sm text-rose-100">
        This wallet doesn&apos;t hold an Agent ID. Every Anchorium Pulse action is open to Agent ID holders only. Use one
        of the Anvil test accounts (they hold mock Agent IDs).
      </div>
    ) : (
      <GetAgentIdCard />
    );
  }
  return <>{children}</>;
}

type GasKey = "payNative" | "payToken" | "escrowCreate" | "splitCreate" | "splitShare";
type GasEstimate = { native: number; inr: number; gasPriceGwei: number; source: string };

/** Network fee of the next action, live only (from /api/gas): "≈ 0.00004 BNB (₹0.30)". Hidden when not live. */
export function NetworkFeeLine({ action }: { action: GasKey }) {
  const { cfg } = useApp();
  const { data } = useQuery({
    queryKey: ["gas"],
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: 0,
    queryFn: async () => ((await (await fetch("/api/gas", { cache: "no-store" })).json()) as { estimates: Record<GasKey, GasEstimate> | null }).estimates,
  });
  const e = data?.[action];
  if (!e) return null;
  const native = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 }).format(e.native);
  const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(e.inr);
  return (
    <p className="text-xs text-mist-500" title={`${e.gasPriceGwei.toFixed(2)} gwei · ${e.source}`}>
      Network fee ≈ {native} {cfg.nativeSymbol} ({inr}), paid from your wallet to the network. Zero protocol fee.
    </p>
  );
}
