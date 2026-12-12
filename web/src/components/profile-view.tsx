"use client";

import { PayCode } from "./pay-code";
import { Clock, ExternalLink, Fingerprint, FlaskConical, KeyRound, Power, PowerOff, RefreshCw, Share2, UserRound } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useConnect, useConnectors } from "wagmi";
import { describeTxError } from "@/lib/errors";
import { shortAddress } from "@/lib/format";
import { txPhaseLabel, useAgentIdentity, useMe, useSelfAccount, useTxRunner } from "@/lib/hooks";
import { hubCalldata } from "@/lib/hub-calls";
import {
  DEMO_PIN,
  ensureDefaultPin,
  forgetPasskey,
  isPinShape,
  PIN_LENGTH,
  platformAuthAvailable,
  readAuthStatus,
  setPin,
  verifyPin,
  type AuthStatus,
} from "@/lib/payment-auth";
import { xIntentUrl } from "@/lib/receipt-shared";
import { isAnvilConnector } from "@/lib/wagmi";
import { useSession } from "@/lib/session-client";
import { useApp } from "./app-context";
import { UpiSettings } from "./upi-settings";
import { ActionGate } from "./form-parts";
import { useUi } from "./providers";
import { useToast } from "./toast";
import { TrustBadge, VerifiedAgentId } from "./trust-badge";
import { Button, Card, CodeBlock, CopyButton, Field, Pill, Sheet, Skeleton, Stat, inputClass } from "./ui";

/** Mock settlement coins local-dev.sh deploys next to mock USDT (18 decimals each). */
const MOCK_COIN_MINTS = [
  ["USDC", "10000000000000000000000", "10,000 mock USDC"],
  ["BTC", "2000000000000000000", "2 mock BTC"],
  ["SOL", "500000000000000000000", "500 mock SOL"],
  ["NEAR", "20000000000000000000000", "20,000 mock NEAR"],
  ["ETH", "30000000000000000000", "30 mock ETH"],
] as const;

function PinField({ id, label, value, onChange, autoFocus }: { id: string; label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <Field label={label} htmlFor={id}>
      <input
        id={id}
        type="password"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        maxLength={PIN_LENGTH}
        autoFocus={autoFocus}
        className={`${inputClass} tabular tracking-[0.5em]`}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, PIN_LENGTH))}
      />
    </Field>
  );
}

/** Touch ID / PIN status for this device, with Change PIN. Payment confirmation is local: no keys, no server. */
function PaymentSecurityCard() {
  const { cfg } = useApp();
  const toast = useToast();
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [bio, setBio] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    await ensureDefaultPin((!(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") && cfg.mode === "local"));
    setStatus(readAuthStatus());
  }, [cfg.mode]);

  useEffect(() => {
    void refresh();
    void platformAuthAvailable().then(setBio);
  }, [refresh]);

  function close() {
    setOpen(false);
    setCurrent("");
    setNext("");
    setConfirm("");
    setError(null);
  }

  async function save() {
    setError(null);
    if (!isPinShape(next)) return setError(`The new PIN must be exactly ${PIN_LENGTH} digits.`);
    if (next !== confirm) return setError("The new PIN and its confirmation don't match.");
    setSaving(true);
    try {
      if (status?.pinSet) {
        const check = await verifyPin(current);
        if (!check.ok) {
          setError(
            check.reason === "locked"
              ? "Too many wrong tries. Wait 30 seconds and try again."
              : check.reason === "wrong"
                ? `Your current PIN is wrong · ${check.triesLeft} ${check.triesLeft === 1 ? "try" : "tries"} left`
                : "Couldn't check your current PIN.",
          );
          return;
        }
      }
      await setPin(next);
      await refresh();
      close();
      toast({ kind: "success", title: "Security PIN changed", body: "Payments on this device now ask for your new PIN." });
    } finally {
      setSaving(false);
    }
  }

  const bioText = status?.passkeyEnrolled
    ? "Ready · a passkey for payment confirmation is saved on this device"
    : bio
      ? "Available · it's set up the first time you choose Touch ID on a payment"
      : bio === false
        ? "Not available in this browser (it needs localhost or HTTPS and a platform authenticator)"
        : "Checking…";
  const pinText = !status ? "Checking…" : !status.pinSet ? "Not set yet · you'll choose one on your first payment" : status.pinIsDefault ? `Local demo PIN ${DEMO_PIN}` : "Your own PIN is set";

  return (
    <Card>
      <div className="flex items-center gap-2">
        <KeyRound className="size-5 text-pulse-300" strokeWidth={1.75} aria-hidden />
        <h2 className="text-base font-semibold text-mist-50">Payment security</h2>
      </div>
      <p className="mt-1 text-sm text-mist-400">
        Every payment asks for Touch ID or your {PIN_LENGTH}-digit PIN on this device before anything is sent. It&apos;s a local check only: your
        wallet still signs every transaction, and Anchorium Pulse never asks for a seed phrase or private key.
      </p>
      <dl className="mt-4 divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-ink-950 text-sm">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-3">
          <dt className="inline-flex items-center gap-2 font-medium text-mist-100">
            <Fingerprint className="size-4 text-mist-400" strokeWidth={1.75} aria-hidden /> Touch ID / device biometrics
          </dt>
          <dd className="text-mist-400 sm:max-w-[60%] sm:text-right">{bioText}</dd>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-3">
          <dt className="inline-flex items-center gap-2 font-medium text-mist-100">
            <KeyRound className="size-4 text-mist-400" strokeWidth={1.75} aria-hidden /> Security PIN
          </dt>
          <dd className="text-mist-400 sm:text-right" data-testid="pin-status">
            {pinText}
          </dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => setOpen(true)} data-testid="change-pin">
          <KeyRound className="size-4" aria-hidden /> {status?.pinSet ? "Change PIN" : "Set PIN"}
        </Button>
        {status?.passkeyEnrolled ? (
          <Button
            variant="ghost"
            onClick={() => {
              forgetPasskey();
              void refresh();
              toast({ kind: "info", title: "Touch ID passkey forgotten", body: "The next Touch ID payment sets it up again." });
            }}
          >
            Forget Touch ID passkey
          </Button>
        ) : null}
      </div>
      <Sheet open={open} onClose={close} title={status?.pinSet ? "Change security PIN" : "Set a security PIN"} description="Stored on this device only, as a salted SHA-256 hash.">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {status?.pinSet ? <PinField id="pin-current" label={status.pinIsDefault ? `Current PIN (local demo PIN is ${DEMO_PIN})` : "Current PIN"} value={current} onChange={setCurrent} autoFocus /> : null}
          <PinField id="pin-new" label={`New ${PIN_LENGTH}-digit PIN`} value={next} onChange={setNext} autoFocus={!status?.pinSet} />
          <PinField id="pin-confirm" label="Confirm new PIN" value={confirm} onChange={setConfirm} />
          {error ? <p className="text-sm text-rose-200">{error}</p> : null}
          <Button type="submit" size="lg" className="w-full" loading={saving}>
            Save PIN
          </Button>
        </form>
      </Sheet>
    </Card>
  );
}

function LocalTestHelper() {
  const { cfg } = useApp();
  const me = useMe();
  const connectors = useConnectors();
  const { mutateAsync, isPending } = useConnect();
  const toast = useToast();
  if (((process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") || cfg.mode !== "local")) return null;
  const deployer = cfg.testAccounts[0]?.address ?? "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const mintCmd = [
    `# Give your own browser wallet a mock Agent ID, mock USDT, USDC, BTC, SOL, NEAR and ETH, and 10 test coins (Anvil only):`,
    `cast send ${cfg.agentId ?? "<MOCK_AGENT_ID>"} "mint(address,string)" <YOUR_ADDRESS> "yourname" --from ${deployer} --unlocked --rpc-url ${cfg.rpcUrl}`,
    `cast send ${cfg.usdt ?? "<MOCK_USDT>"} "mint(address,uint256)" <YOUR_ADDRESS> 10000000000000000000000 --from ${deployer} --unlocked --rpc-url ${cfg.rpcUrl}`,
    ...MOCK_COIN_MINTS.filter(([coin]) => cfg.tokens[coin]).map(
      ([coin, wei, label]) => `cast send ${cfg.tokens[coin]} "mint(address,uint256)" <YOUR_ADDRESS> ${wei} --from ${deployer} --unlocked --rpc-url ${cfg.rpcUrl}   # ${label}`,
    ),
    `cast send <YOUR_ADDRESS> --value 10ether --from ${deployer} --unlocked --rpc-url ${cfg.rpcUrl}`,
  ].join("\n");
  return (
    <Card className="border-ember-300/25!">
      <div className="mb-4 flex items-center gap-2">
        <FlaskConical className="size-5 text-ember-200" aria-hidden />
        <h2 className="text-base font-semibold text-mist-50">Local Anvil Test Helper</h2>
        <Pill tone="amber" className="ml-auto">
          ₹0 · chain 31337
        </Pill>
      </div>
      {cfg.testAccounts.length === 0 ? (
        <p className="text-sm text-mist-300">
          No test accounts found. Run <code className="text-mist-100">./contracts/script/local-dev.sh</code> with Anvil running.
        </p>
      ) : (
        <ul className="space-y-2">
          {cfg.testAccounts.map((a) => {
            const connector = connectors.find((c) => isAnvilConnector(c.id) && c.id === `anvil-${a.index}`);
            const active = me.address?.toLowerCase() === a.address.toLowerCase();
            return (
              <li key={a.address} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-white/[0.08] bg-ink-950 p-3">
                <div className="flex min-w-48 flex-1 items-center gap-3">
                  <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-ink-800 text-sm font-semibold text-ember-200">#{a.index}</span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-mist-50">{a.handle ? `${a.handle}.ai` : `Account #${a.index}`}</p>
                    <p className="truncate font-mono text-xs text-mist-400">{a.address}</p>
                  </div>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <CopyButton text={a.address} label={`Copy address of account ${a.index}`} iconOnly />
                  {a.handle ? <CopyButton text={`${a.handle}.ai`} label="Copy handle" size="sm" /> : null}
                  {connector ? (
                    <Button
                      size="sm"
                      variant={active ? "ghost" : "secondary"}
                      disabled={active || isPending}
                      onClick={async () => {
                        try {
                          await mutateAsync({ connector, chainId: cfg.chainId });
                        } catch (error) {
                          toast({ kind: "error", title: "Couldn't switch account", body: describeTxError(error) });
                        }
                      }}
                    >
                      {active ? "In use" : "Use"}
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <details className="mt-4 text-sm text-mist-300">
        <summary className="cursor-pointer font-medium text-mist-100">Use your own browser wallet locally</summary>
        <div className="mt-3 space-y-2">
          <p className="text-xs text-mist-400">Anvil signs these with its unlocked dev account, so no key is needed. Replace &lt;YOUR_ADDRESS&gt;.</p>
          <CodeBlock code={mintCmd} />
        </div>
      </details>
    </Card>
  );
}

/** Pay link + QR + share buttons. Used for an active hub profile, and for the plain wallet link while the hub isn't deployed. */
function PayLinkCard({ payLink, target, handle, inviteLink, note }: { payLink: string; target: string; handle: string | null; inviteLink: string | null; note?: string }) {
  return (
    <Card>
      <div className="flex items-center gap-2">
        <Share2 className="size-5 text-pulse-300" aria-hidden />
        <h2 className="text-base font-semibold text-mist-50">Your payment link</h2>
      </div>
      <p className="mt-1 text-sm text-mist-400">{note ?? "Anyone with an Agent ID can pay you in ₹, $ or € from this page."}</p>
      <div className="mt-4 flex flex-col items-center gap-4 sm:flex-row sm:items-start">
        <PayCode value={payLink} label={`Scan to pay ${handle ?? "me"}`} />
        <div className="w-full min-w-0 flex-1 space-y-2">
          <div className="rounded-xl border border-white/[0.08] bg-ink-950 p-3 font-mono text-sm break-all text-mist-100">{payLink}</div>
          <p className="text-[13px] text-mist-400">Point a phone camera at the code, or send the link.</p>
          {handle ? (
            <p className="text-[13px] text-mist-400">
              Invite friends with <span className="break-all font-mono text-mist-200">{inviteLink}</span>: we&apos;ll know they came from you.
            </p>
          ) : null}
        </div>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <span data-share className="contents">
          <CopyButton text={payLink} label="Copy link" size="md" variant="primary" />
        </span>
        <a
          href={`https://wa.me/?text=${encodeURIComponent(`Pay me by name on Anchorium Pulse: ${payLink}`)}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.12] text-sm font-medium text-mist-50 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
        >
          Share on WhatsApp
        </a>
        <Link
          href={`/pay/${target}`}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.12] text-sm font-medium text-mist-50 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
        >
          Open page <ExternalLink className="size-4" aria-hidden />
        </Link>
        <a
          href={xIntentUrl(`Pay me on Anchorium Pulse: ${handle ?? "my Agent ID"} • Verified Agent ID`, payLink)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.12] text-sm font-medium text-mist-50 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
        >
          Share on X
        </a>
      </div>
    </Card>
  );
}

/**
 * The top card while AgentPayHub isn't deployed (NEXT_PUBLIC_HUB_ADDRESS empty). The hub-backed profile query can't
 * run without it, so instead of a skeleton that never resolves, show what the wallet and the Agent ID contract can.
 */
function HubPendingProfile({ address }: { address: `0x${string}` }) {
  const id = useAgentIdentity();
  const handle = id.data?.handle ? `${id.data.handle}.ai` : null;
  return (
    <Card>
      <div className="space-y-5">
        <div className="flex flex-wrap items-start gap-4">
          <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-pulse-400/[0.14] text-2xl font-semibold text-pulse-200">
            {(id.data?.handle ?? address.slice(2, 3)).slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-2xl font-semibold tracking-tight text-mist-50">{handle ?? shortAddress(address)}</h1>
            <p className="truncate font-mono text-xs text-mist-400">{address}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {id.data?.holder ? <VerifiedAgentId /> : id.data?.holder === false ? <Pill>No Agent ID on this wallet</Pill> : null}
              <Pill tone="amber">Profile goes live with AgentPayHub</Pill>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Trust score" value="—" hint="Soulbound · unique payers" />
          <Stat label="Payments sent" value="—" />
          <Stat label="Payments received" value="—" />
          <Stat label="Escrows completed" value="—" />
        </div>

        <div className="rounded-xl border border-ember-300/25 bg-ink-950 p-4">
          <p className="inline-flex items-center gap-2 text-sm font-semibold text-mist-50">
            <Clock className="size-4 text-ember-200" aria-hidden /> On-chain profile opens with AgentPayHub
          </p>
          <p className="mt-1 text-sm text-mist-400">
            Your trust score, handle lookups, activation and payment counts live in the AgentPayHub contract, which isn&apos;t deployed on BNB Smart
            Chain yet. Until then, anyone can pay this wallet directly in BNB or USDT with the link below, and you can take card payments
            through Stripe with a payment link from Orders.
          </p>
          <Link
            href="/orders"
            className="mt-3 inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-white/[0.12] px-4 text-sm font-medium text-mist-50 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
          >
            Create a card payment link <ExternalLink className="size-4" aria-hidden />
          </Link>
        </div>
      </div>
    </Card>
  );
}

export function ProfileView() {
  const session = useSession();
  const { cfg } = useApp();
  const me = useMe();
  const self = useSelfAccount();
  const tx = useTxRunner();
  const { openConnect } = useUi();
  const [origin, setOrigin] = useState(cfg.siteUrl ?? "");
  useEffect(() => {
    if (!cfg.siteUrl) setOrigin(window.location.origin);
  }, [cfg.siteUrl]);

  if (!me.isConnected || !me.address) {
    return (
      <div className="space-y-6">
        <Card className="text-center">
          <UserRound className="mx-auto size-10 text-mist-400" aria-hidden />
          <h1 className="mt-3 text-xl font-semibold text-mist-50">Your Anchorium Pulse profile</h1>
          <p className="mx-auto mt-1 max-w-sm text-sm text-mist-400">
            Connect the wallet that holds your Agent ID to see your trust score and activate payments.
          </p>
          <Button className="mt-5" onClick={openConnect}>
            Connect wallet
          </Button>
        </Card>
        <PaymentSecurityCard />
        {(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") ? null : <LocalTestHelper />}
      </div>
    );
  }

  if (!cfg.hub) {
    const walletLink = `${origin}/pay/${me.address}`;
    return (
      <div className="space-y-6">
        <HubPendingProfile address={me.address} />
        <PayLinkCard
          payLink={walletLink}
          target={me.address}
          handle={null}
          inviteLink={null}
          note="Works today: anyone can pay this wallet directly in BNB or USDT, priced in ₹, $ or €. No profile or contract needed."
        />
        <PaymentSecurityCard />
        {(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") ? null : <LocalTestHelper />}
      </div>
    );
  }

  const data = self.data;
  const handle = data?.handle ? `${data.handle}.ai` : null;
  const target = data?.handle ? `${data.handle}.ai` : me.address;
  const payLink = `${origin}/pay/${target}`;
  const inviteLink = handle ? `${origin}/?ref=${handle}` : null;
  const active = !!data?.profile.active;

  return (
    <div className="space-y-6">
      <Card>
        {self.isError ? (
          <div className="space-y-3 text-center">
            <p className="text-sm font-semibold text-mist-50">Couldn&apos;t load your profile from the chain</p>
            <p className="text-sm text-mist-400">The BNB Smart Chain RPC didn&apos;t answer. Your funds and history are safe on-chain.</p>
            <Button variant="secondary" loading={self.isFetching} onClick={() => void self.refetch()}>
              <RefreshCw className="size-4" aria-hidden /> Try again
            </Button>
          </div>
        ) : self.isPending || !data ? (
          <div className="space-y-3">
            <Skeleton className="h-14" />
            <Skeleton className="h-24" />
          </div>
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap items-start gap-4">
              <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-pulse-400/[0.14] text-2xl font-semibold text-pulse-200">
                {(data.handle ?? me.address.slice(2, 3)).slice(0, 1).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-2xl font-semibold tracking-tight text-mist-50">{handle ?? shortAddress(me.address)}</h1>
                <p className="truncate font-mono text-xs text-mist-400">{me.address}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {data.holder ? <VerifiedAgentId /> : <Pill tone="rose">No Agent ID on this wallet</Pill>}
                  {active ? <Pill tone="pulse">Profile active</Pill> : <Pill>Profile not activated</Pill>}
                </div>
              </div>
              <TrustBadge score={data.profile.uniqueTrustedPayers} />
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label="Trust score" value={data.profile.uniqueTrustedPayers} hint="Soulbound · unique payers" />
              <Stat label="Payments sent" value={data.profile.paymentsSent} />
              <Stat label="Payments received" value={data.profile.paymentsReceived} />
              <Stat label="Escrows completed" value={data.profile.escrowsCompleted} />
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-ink-950 p-4">
              <p className="text-sm font-semibold text-mist-50">{active ? "You're receiving payments" : "Activate to receive payments"}</p>
              <p className="mt-1 text-sm text-mist-400">
                {active
                  ? "People can pay you by handle and include you in split bills. Deactivate any time; your history and trust score stay."
                  : "Opt in so people can find you by handle and pay you. Nobody can look you up until you do. Activation moves no funds."}
              </p>
              <div className="mt-3">
                <ActionGate>
                  {active ? (
                    <Button
                      variant="danger"
                      loading={tx.busy}
                      onClick={() => void tx.run([{ label: "Deactivate profile", to: cfg.hub!, data: hubCalldata.deactivateProfile(), value: 0n }], null)}
                    >
                      <PowerOff className="size-4" aria-hidden /> {tx.busy ? txPhaseLabel(tx.state) : "Deactivate profile"}
                    </Button>
                  ) : (
                    <Button
                      loading={tx.busy}
                      disabled={!data.holder}
                      onClick={() => void tx.run([{ label: "Activate profile", to: cfg.hub!, data: hubCalldata.activateProfile(), value: 0n }], null)}
                    >
                      <Power className="size-4" aria-hidden /> {tx.busy ? txPhaseLabel(tx.state) : "Activate profile"}
                    </Button>
                  )}
                </ActionGate>
              </div>
            </div>
          </div>
        )}
      </Card>

      {active ? <PayLinkCard payLink={payLink} target={target} handle={handle} inviteLink={inviteLink} /> : null}

      {active ? <UpiSettings walletSignIn={session.user?.provider === "wallet"} /> : null}

      <PaymentSecurityCard />
      {(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") ? null : <LocalTestHelper />}
    </div>
  );
}
