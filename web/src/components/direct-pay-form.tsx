"use client";

import { useQuery } from "@tanstack/react-query";
import { ExternalLink, LoaderCircle, Send, Wallet } from "lucide-react";
import { useState, type ReactNode } from "react";
import { encodeFunctionData, erc20Abi, getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { agentPayHubAbi } from "@/lib/abi";
import { COIN_META, coinAddress } from "@/lib/coins";
import { describeTxError } from "@/lib/errors";
import { formatFiatMinor, minorToDecimalString, parseFiatMinor, type Fiat } from "@/lib/fiat";
import { sameAddress, shortAddress, utf8Bytes } from "@/lib/format";
import { fetchQuote, txPhaseLabel, useDebounced, useMe, useQuote, useTxRunner } from "@/lib/hooks";
import type { TxStep } from "@/lib/hub-calls";
import { useApp } from "./app-context";
import { AmountField, MemoField, QuoteLine } from "./form-parts";
import { usePrefs } from "./prefs";
import { useUi } from "./providers";
import { useToast } from "./toast";
import { Button, Field, inputClass } from "./ui";
import { SwitchChainButton } from "./wallet-button";

export type Target =
  | { status: "empty" }
  | { status: "loading" }
  | { status: "invalid"; message: string }
  | { status: "ok"; address: Address; label: string };

/** EIP-7702 delegated accounts carry code but are still people's wallets. */
const isDelegatedEoa = (code: Hex | undefined) => !!code && code.toLowerCase().startsWith("0xef0100");

/**
 * Resolves what a direct transfer may be sent to: any wallet address, or an opted-in ".ai" name (through the hub).
 * Contracts are refused (coins sent to most contracts are lost), and so are the hub and the coin contracts themselves.
 */
export function useDirectTarget(input: string): Target {
  const { cfg, publicClient } = useApp();
  const { address: me } = useMe();
  const raw = input.trim().replace(/^@/, "");
  const value = useDebounced(raw, 300);
  const query = useQuery({
    queryKey: ["direct-target", cfg.hub, value],
    enabled: !!value,
    staleTime: 30_000,
    retry: 1,
    queryFn: async (): Promise<Target> => {
      let account: Address;
      let label: string;
      if (isAddress(value)) {
        account = getAddress(value);
        label = shortAddress(account);
      } else {
        if (!/^[^\s/?#]{1,64}$/.test(value)) return { status: "invalid", message: "Enter a 0x wallet address or a .ai name." };
        if (!cfg.hub) return { status: "invalid", message: "Use their 0x wallet address." };
        const name = value.replace(/\.ai$/i, "");
        account = await publicClient.readContract({ address: cfg.hub, abi: agentPayHubAbi, functionName: "resolveActiveProfile", args: [name] });
        if (account === zeroAddress) return { status: "invalid", message: `${name}.ai hasn't turned on payments. Ask them for their wallet address.` };
        label = `${name}.ai`;
      }
      if (account === zeroAddress) return { status: "invalid", message: "That's the zero address. Coins sent there are burned." };
      const blocked = [cfg.hub, ...Object.values(cfg.tokens)].filter(Boolean) as Address[];
      if (blocked.some((b) => sameAddress(b, account))) return { status: "invalid", message: "That's a contract address, not a wallet. Coins sent there would be lost." };
      const code = await publicClient.getCode({ address: account });
      if (code && code !== "0x" && !isDelegatedEoa(code)) {
        return { status: "invalid", message: "That address is a smart contract, not a wallet. Coins sent there may be lost, so it's blocked." };
      }
      return { status: "ok", address: account, label };
    },
  });
  if (!raw) return { status: "empty" };
  if (value !== raw || query.isPending) return { status: "loading" };
  if (query.isError) return { status: "invalid", message: "Couldn't reach BNB Smart Chain to check this address. Try again." };
  const t = query.data;
  if (t?.status === "ok" && me && sameAddress(t.address, me)) return { status: "invalid", message: "That's your own wallet." };
  return t ?? { status: "loading" };
}

export type DirectPaid = { hash: Hex; to: Address; tokenText: string; fiatText: string };

/**
 * Direct wallet payment: a plain BNB or USDT transfer from the connected wallet (Brave, MetaMask, Trust…) to any
 * wallet. No Agent ID needed on either side, no contract in between, so no escrow, refunds or trust score.
 */
export function DirectPayForm({
  fixedRecipient,
  fixed,
  initialTo = "",
  onPaid,
  intro,
}: {
  fixedRecipient?: { address: Address; label: string };
  fixed?: { fiat: Fiat; amountMinor: bigint; memo: string };
  initialTo?: string;
  onPaid?: (hash: Hex) => void;
  intro?: ReactNode;
}) {
  const { cfg, publicClient } = useApp();
  const prefs = usePrefs();
  const asset = prefs.asset;
  const fiat = fixed?.fiat ?? prefs.fiat;
  const me = useMe();
  const { openConnect } = useUi();
  const toast = useToast();
  const tx = useTxRunner();
  const [to, setTo] = useState(initialTo);
  const [amountInput, setAmount] = useState("");
  const [memoInput, setMemo] = useState("");
  const [done, setDone] = useState<DirectPaid | null>(null);
  const amount = fixed ? minorToDecimalString(fixed.amountMinor) : amountInput;
  const memo = fixed ? fixed.memo : memoInput;
  const looked = useDirectTarget(fixedRecipient ? "" : to);
  const target: Target = fixedRecipient ? { status: "ok", address: fixedRecipient.address, label: fixedRecipient.label } : looked;
  const minor = parseFiatMinor(amount);
  const quote = useQuote(minor ? { fiat, amount, token: asset, action: "pay" } : null);
  const balance = useQuery({
    queryKey: ["direct-balance", me.address, asset],
    enabled: !!me.address && !me.wrongChain,
    refetchInterval: 20_000,
    queryFn: async () => {
      const token = coinAddress(cfg.tokens, asset);
      if (asset === "NATIVE" || !token || token === zeroAddress) return publicClient.getBalance({ address: me.address as Address });
      return publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [me.address as Address] });
    },
  });
  const needWei = quote.data && quote.data.token === asset ? BigInt(quote.data.tokenAmountWei) : null;
  const short = needWei !== null && balance.data !== undefined && balance.data < needWei;
  const ready = target.status === "ok" && minor !== null && utf8Bytes(memo) <= 64 && !short;
  const symbol = asset === "NATIVE" ? cfg.nativeSymbol : COIN_META[asset].label;

  async function send() {
    if (!me.address || target.status !== "ok") return;
    try {
      const q = await fetchQuote({ fiat, amount, token: asset, action: "pay" });
      const amountWei = BigInt(q.tokenAmountWei);
      if (amountWei <= 0n) throw new Error("The amount is too small to send.");
      const token = coinAddress(cfg.tokens, asset);
      const step: TxStep =
        asset === "NATIVE"
          ? { label: `Send ${symbol}`, to: target.address, data: "0x", value: amountWei }
          : (() => {
              if (!token || token === zeroAddress) throw new Error(`${symbol} isn't available on this chain.`);
              return {
                label: `Send ${symbol}`,
                to: token,
                data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [target.address, amountWei] }),
                value: 0n,
              };
            })();
      const result = await tx.run([step], {
        action: "Direct wallet payment",
        recipient: target.label,
        fiatTotal: q.fiatAmountFormatted,
        coin: q.tokenAmountFormatted,
      });
      if (!result) return;
      setDone({ hash: result.hash, to: target.address, tokenText: q.tokenAmountFormatted, fiatText: q.fiatAmountFormatted });
      onPaid?.(result.hash);
      void balance.refetch();
      if (!fixed) {
        setAmount("");
        setMemo("");
      }
    } catch (error) {
      toast({ kind: "error", title: "Couldn't send the payment", body: describeTxError(error) });
    }
  }

  let hint: ReactNode = "Any wallet address on BNB Smart Chain (0x…), or a .ai name that has turned on payments.";
  if (target.status === "loading")
    hint = (
      <span className="inline-flex items-center gap-1.5">
        <LoaderCircle className="size-3 animate-spin" aria-hidden /> Checking…
      </span>
    );
  if (target.status === "invalid") hint = <span className="text-rose-300">{target.message}</span>;
  if (target.status === "ok") hint = <span className="text-pulse-200">Sending to {target.label === shortAddress(target.address) ? target.address : `${target.label} (${shortAddress(target.address)})`}</span>;

  const amountText = minor ? ` ${formatFiatMinor(minor, fiat)}` : "";
  return (
    <div className="space-y-5" data-testid="direct-pay">
      {intro}
      {fixedRecipient ? null : (
        <Field label="Send to" htmlFor="direct-to" hint={hint}>
          <input id="direct-to" className={inputClass} placeholder="0x… or name.ai" value={to} onChange={(e) => setTo(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
      )}
      {fixed ? (
        <QuoteLine quote={minor ? quote.data : undefined} isFetching={quote.isFetching} error={minor ? quote.error : null} />
      ) : (
        <>
          <AmountField id="direct-amount" value={amount} onChange={setAmount} fiat={fiat}>
            <QuoteLine quote={minor ? quote.data : undefined} isFetching={quote.isFetching} error={minor ? quote.error : null} />
          </AmountField>
          <MemoField id="direct-memo" value={memo} onChange={setMemo} placeholder="Note for yourself (optional, not sent on-chain)" />
        </>
      )}
      {!me.isConnected ? (
        <Button size="lg" className="w-full" onClick={openConnect}>
          <Wallet className="size-5" aria-hidden /> Connect wallet to pay
        </Button>
      ) : me.wrongChain ? (
        <SwitchChainButton size="lg" className="w-full" />
      ) : (
        <Button size="lg" className="w-full" onClick={() => void send()} disabled={!ready} loading={tx.busy}>
          {tx.busy ? txPhaseLabel(tx.state) : (<><Send className="size-5" aria-hidden /> Send{amountText} in {symbol}</>)}
        </Button>
      )}
      {me.isConnected && !me.wrongChain && balance.data !== undefined ? (
        <p className={short ? "text-xs text-rose-300" : "text-xs text-mist-500"}>
          {short ? `Not enough ${symbol} in this wallet for that amount. ` : ""}
          Wallet balance: {formatUnits18(balance.data)} {symbol}
          {asset !== "NATIVE" ? ` · you also need a little ${cfg.nativeSymbol} for the network fee` : ""}
        </p>
      ) : null}
      <p className="text-xs text-mist-500">
        A direct wallet payment goes straight from your wallet to theirs in one transaction. There&apos;s no escrow and no refund, so check the address. Zero protocol fee;
        you only pay the BNB Smart Chain network fee.
      </p>
      {done ? (
        <div className="rounded-xl border border-pulse-400/30 bg-pulse-400/[0.06] p-4 text-sm" role="status" data-testid="direct-paid">
          <p className="font-semibold text-pulse-100">
            Sent {done.tokenText} ({done.fiatText})
          </p>
          <p className="mt-1 text-mist-300">To {done.to}</p>
          {cfg.explorerTxBase ? (
            <a href={`${cfg.explorerTxBase}${done.hash}`} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-pulse-300 underline underline-offset-2">
              View on BscScan <ExternalLink className="size-3.5" aria-hidden />
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function formatUnits18(v: bigint): string {
  const n = Number(v) / 1e18;
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: n >= 1 ? 4 : 6 }).format(n);
}
