"use client";

import {
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
  Bot,
  Fingerprint,
  Lock,
  Menu,
  Receipt,
  ShieldCheck,
  Split,
  Users,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { LogoMark } from "@/components/logo";
import { cx } from "@/components/ui";
import { ParticleField, type ShapeKind } from "./particle-field";

const TRY_HREF = "/login?callbackUrl=/dashboard";

/** A plain label for each particle shape. No amounts or names: nothing here pretends to be a real payment. */
const SHAPE_CAPTION: Record<ShapeKind, string> = {
  rupee: "Price it in rupees",
  dollar: "Or in dollars",
  euro: "Or in euros",
  coin: "Settles on BNB Chain",
};

const NAV = [
  { href: "#how", label: "How it works" },
  { href: "#features", label: "Features" },
  { href: "#agents", label: "For agents" },
  { href: "#safety", label: "Safety" },
];

const WALLETS = ["MetaMask", "Binance Wallet", "Brave Wallet", "Trust Wallet", "OKX Wallet", "Rabby", "Coinbase Wallet", "Google", "GitHub"];

const MANIFESTO =
  "Paying an agent should feel like paying a friend. A name you can trust, a price in your own currency, and a way back if the work never arrives.";

type Feature = { icon: LucideIcon; tags: string[]; title: string; body: string };
const FEATURES: Feature[] = [
  {
    icon: Zap,
    tags: ["₹ · $ · €", "BNB", "USDT"],
    title: "Instant pay",
    body: "Type an amount in rupees, dollars or euros. We quote the exact coin, your wallet signs, and the receipt is on-chain in seconds.",
  },
  {
    icon: Lock,
    tags: ["Escrow", "Deadline", "Refund"],
    title: "Escrow that builds trust",
    body: "Money waits in the contract until you release it. Miss the deadline and you take it back. Every release raises the payee's trust score.",
  },
  {
    icon: Split,
    tags: ["Share link", "Live", "Opt-in"],
    title: "Split the bill",
    body: "Split ₹400 four ways with one link. Friends pay their share from any wallet, and everyone sees who has paid.",
  },
];

const STEPS = [
  { n: "01", title: "Sign in", body: "With your wallet, Google or GitHub. Signing in never moves money." },
  { n: "02", title: "Turn on payments", body: "One transaction makes your .ai name payable. Only people who know your name can find you." },
  { n: "03", title: "Pay a .ai name", body: "Send ₹10 to a friend, lock a job in escrow or join a split. Done in under a minute." },
];

/* ───────────────────────── small motion helpers ───────────────────────── */

/** Adds .is-in to [data-reveal] elements once they scroll into view. */
function useReveal(root: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    el.classList.add("js");
    const targets = el.querySelectorAll<HTMLElement>("[data-reveal]");
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) {
            e.target.classList.add("is-in");
            io.unobserve(e.target);
          }
      },
      { threshold: 0.15, rootMargin: "0px 0px -8% 0px" },
    );
    targets.forEach((t) => io.observe(t));
    return () => io.disconnect();
  }, [root]);
}

/** Lights up a paragraph word by word as it scrolls through the viewport. */
function ScrollWords({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [progress, setProgress] = useState(1);
  const words = text.split(" ");
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const p = (window.innerHeight * 0.85 - r.top) / (r.height + window.innerHeight * 0.35);
      setProgress(Math.max(0, Math.min(1, p)));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);
  const lit = Math.round(progress * words.length);
  return (
    <p ref={ref} className={className}>
      {words.map((w, i) => (
        <span key={i} className={cx("l-word", i < lit ? "text-mist-50" : "text-mist-50/20")}>
          {w}{" "}
        </span>
      ))}
    </p>
  );
}

/** Rolls a number up with an ease-out when it scrolls into view. */
function CountUp({ to, prefix = "", suffix = "", decimals = 0 }: { to: number; prefix?: string; suffix?: string; decimals?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [value, setValue] = useState(to);
  useEffect(() => {
    const el = ref.current;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setValue(0);
    let raf = 0;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        io.disconnect();
        const t0 = performance.now();
        const tick = (now: number) => {
          const k = Math.min(1, (now - t0) / 1600);
          setValue(to * (1 - Math.pow(1 - k, 3)));
          if (k < 1) raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      },
      { threshold: 0.4 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [to]);
  return (
    <span ref={ref} className="tabular">
      {prefix}
      {value.toFixed(decimals)}
      {suffix}
    </span>
  );
}

function PrimaryCta({ children, className, href = TRY_HREF }: { children: ReactNode; className?: string; href?: string }) {
  return (
    <Link
      href={href}
      className={cx(
        "group inline-flex h-12 items-center gap-2 rounded-full bg-pulse-400 pl-6 pr-2 text-[15px] font-semibold text-ink-950 transition-[transform,background-color] duration-200 hover:scale-[1.02] hover:bg-pulse-300 active:scale-[0.98]",
        className,
      )}
    >
      {children}
      <span className="grid size-8 place-items-center rounded-full bg-ink-950/90 text-pulse-300 transition-transform duration-300 group-hover:translate-x-0.5">
        <ArrowUpRight className="size-4" aria-hidden />
      </span>
    </Link>
  );
}

/* ───────────────────────── page ───────────────────────── */

export function LandingView() {
  const root = useRef<HTMLDivElement>(null);
  const [shape, setShape] = useState<ShapeKind>("rupee");
  const [menuOpen, setMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  useReveal(root);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const caption = SHAPE_CAPTION[shape];

  return (
    <div ref={root} className="landing relative min-h-dvh text-mist-50">
      <div className="l-grain" aria-hidden />

      {/* ── Nav: centered glass pill ── */}
      <header className="fixed inset-x-0 top-3 z-50 px-4 sm:top-4">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
          <Link href="/" aria-label="Anchorium Pulse home" className="liquid-glass grid size-12 shrink-0 place-items-center rounded-full">
            <LogoMark className="size-8" />
          </Link>
          <nav
            aria-label="Main"
            className={cx(
              "liquid-glass hidden items-center gap-1 rounded-full p-1.5 transition-colors duration-300 md:flex",
              scrolled && "liquid-glass-strong",
            )}
          >
            {NAV.map((n) => (
              <a key={n.href} href={n.href} className="rounded-full px-3.5 py-2 text-sm font-medium text-mist-100/90 transition-colors hover:bg-white/[0.06] hover:text-mist-50">
                {n.label}
              </a>
            ))}
            <Link
              href={TRY_HREF}
              className="ml-1 inline-flex items-center gap-1.5 rounded-full bg-mist-50 px-4 py-2 text-sm font-semibold text-ink-950 transition-colors hover:bg-pulse-200"
            >
              Try now <ArrowUpRight className="size-4" aria-hidden />
            </Link>
          </nav>
          <div className="flex items-center gap-2 md:w-12">
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-expanded={menuOpen}
              aria-label={menuOpen ? "Close menu" : "Open menu"}
              className="liquid-glass grid size-12 place-items-center rounded-full md:hidden"
            >
              {menuOpen ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}
            </button>
          </div>
        </div>
        {menuOpen ? (
          <div className="liquid-glass liquid-glass-strong mx-auto mt-2 max-w-6xl rounded-3xl p-2 md:hidden animate-pop">
            {NAV.map((n) => (
              <a key={n.href} href={n.href} onClick={() => setMenuOpen(false)} className="block rounded-2xl px-4 py-3 text-[15px] text-mist-100 hover:bg-white/[0.05]">
                {n.label}
              </a>
            ))}
            <Link href={TRY_HREF} className="mt-1 flex items-center justify-center gap-2 rounded-2xl bg-pulse-400 px-4 py-3 text-[15px] font-semibold text-ink-950">
              Try now <ArrowUpRight className="size-4" aria-hidden />
            </Link>
          </div>
        ) : null}
      </header>

      <main>
        {/* ── Hero: gold particle currency morph ── */}
        <section className="relative flex min-h-[100svh] flex-col overflow-hidden">
          <ParticleField className="absolute inset-0 size-full" onShapeChange={setShape} />
          {/* Keeps the copy readable where it overlaps particles on phones. */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[62%] bg-gradient-to-t from-[#070707] via-[#070707]/85 to-transparent lg:hidden" />
          <div className="pointer-events-none absolute inset-y-0 left-0 hidden w-[55%] bg-gradient-to-r from-[#070707] via-[#070707]/70 to-transparent lg:block" />

          <div className="relative mx-auto flex w-full max-w-6xl flex-1 flex-col justify-end px-4 pb-10 pt-28 sm:px-6 lg:justify-center lg:pb-16">
            <div className="max-w-[640px]">
              <div className="l-in liquid-glass inline-flex items-center gap-2 rounded-full py-1 pl-1 pr-3.5 text-sm text-mist-100/90" style={{ "--d": "0.3s" } as CSSProperties}>
                <span className="rounded-full bg-mist-50 px-2 py-0.5 text-xs font-semibold text-ink-950">New</span>
                Pay any verified Agent ID
              </div>
              <h1 className="mt-5 text-[46px] font-semibold leading-[0.98] tracking-[-0.035em] sm:text-[64px] lg:text-[84px]">
                <span className="l-in block" style={{ "--d": "0.45s" } as CSSProperties}>
                  Pay any <span className="font-serif font-normal italic tracking-[-0.01em] text-pulse-300">.ai</span> name,
                </span>
                <span className="l-in block" style={{ "--d": "0.6s" } as CSSProperties}>
                  in <span className="font-serif font-normal italic tracking-[-0.01em]">rupees</span>.
                </span>
              </h1>
              <p className="l-in mt-5 max-w-[46ch] text-[16px] font-light leading-relaxed text-mist-300 sm:text-[17px]" style={{ "--d": "0.8s" } as CSSProperties}>
                Send ₹, $ or € to a verified Agent ID. It settles on BNB Chain in seconds, with escrow when the job isn&apos;t done yet. Your keys
                never leave your wallet.
              </p>
              <div className="l-in mt-8 flex flex-wrap items-center gap-x-6 gap-y-4" style={{ "--d": "1s" } as CSSProperties}>
                <PrimaryCta>Try now</PrimaryCta>
                <a href="/l/demologo99" className="group inline-flex items-center gap-2 text-[15px] font-medium text-mist-100 transition-colors hover:text-mist-50">
                  Pay a demo link by card
                  <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
                </a>
                <a href="#how" className="group inline-flex items-center gap-2 text-[15px] font-medium text-mist-100 transition-colors hover:text-mist-50">
                  See how it works
                  <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
                </a>
              </div>
            </div>

            {/* Label for the particle shape (a currency, never a payment). */}
            <div
              className="l-in liquid-glass absolute right-4 top-[38%] hidden items-center gap-3 rounded-2xl px-4 py-3 sm:right-6 lg:flex xl:right-[6%]"
              style={{ "--d": "1.2s" } as CSSProperties}
              aria-live="polite"
            >
              <span className="l-live size-2 rounded-full bg-pulse-400" aria-hidden />
              <span key={shape} className="animate-pop text-sm">
                <span className="text-mist-100">{caption}</span>
              </span>
            </div>

            <div className="l-in mt-10 grid max-w-[640px] grid-cols-3 gap-2 sm:gap-3" style={{ "--d": "1.25s" } as CSSProperties}>
              {[
                { v: "₹0", l: "Protocol fee" },
                { v: "2", l: "Coins: BNB and USDT" },
                { v: "100%", l: "Self-custody" },
              ].map((s) => (
                <div key={s.l} className="liquid-glass rounded-2xl px-3 py-3 sm:px-4 sm:py-4">
                  <p className="font-serif text-[28px] leading-none text-mist-50 sm:text-[36px]">{s.v}</p>
                  <p className="mt-1.5 text-[12px] leading-tight text-mist-400 sm:text-[13px]">{s.l}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── Works with ── */}
        <section aria-label="Works with" className="border-y border-white/[0.06] py-6">
          <div className="mx-auto flex max-w-6xl flex-col items-center gap-4 px-4 sm:flex-row sm:px-6">
            <p className="shrink-0 text-[13px] text-mist-400">Sign in or pay with</p>
            <div className="l-marquee w-full">
              <div className="l-marquee-track">
                {[...WALLETS, ...WALLETS].map((w, i) => (
                  <span key={i} className="whitespace-nowrap rounded-full border border-white/[0.08] px-4 py-2 font-serif text-[19px] italic text-mist-200">
                    {w}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* ── Manifesto ── */}
        <section className="mx-auto max-w-5xl px-4 py-28 sm:px-6 sm:py-36">
          <p className="mb-6 text-sm text-mist-400">// Why Pulse</p>
          <ScrollWords text={MANIFESTO} className="text-[30px] font-medium leading-[1.15] tracking-[-0.02em] sm:text-[44px] lg:text-[54px]" />
        </section>

        {/* ── Features ── */}
        <section id="features" className="mx-auto max-w-6xl scroll-mt-24 px-4 pb-28 sm:px-6">
          <p className="text-sm text-mist-400" data-reveal>
            // Three ways to pay
          </p>
          <h2 className="mt-3 max-w-[16ch] text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[64px]" data-reveal>
            Built for the <span className="font-serif font-normal italic text-pulse-300">real</span> way people pay.
          </h2>
          <div className="mt-12 grid gap-3 md:grid-cols-3">
            {FEATURES.map((f, i) => (
              <article
                key={f.title}
                data-reveal
                style={{ "--d": `${i * 0.12}s` } as CSSProperties}
                className="liquid-glass group flex min-h-[340px] flex-col rounded-[1.25rem] p-6 transition-transform duration-500 hover:-translate-y-1"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="grid size-11 place-items-center rounded-xl bg-pulse-400/10 text-pulse-300">
                    <f.icon className="size-5" aria-hidden />
                  </span>
                  {f.tags.map((t) => (
                    <span key={t} className="rounded-full border border-white/[0.08] px-2.5 py-1 text-[12px] text-mist-300">
                      {t}
                    </span>
                  ))}
                </div>
                <div className="flex-1" />
                <h3 className="font-serif text-[34px] leading-none text-mist-50">{f.title}</h3>
                <p className="mt-3 max-w-[34ch] text-[15px] font-light leading-relaxed text-mist-300">{f.body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* ── Stripe: card in, crypto out, one ledger ── */}
        <section id="stripe" className="scroll-mt-24 border-t border-white/[0.06] py-28">
          <div className="mx-auto max-w-6xl px-4 sm:px-6">
            <p className="text-sm text-mist-400" data-reveal>
              // Powered by Stripe
            </p>
            <h2 className="mt-3 max-w-[18ch] text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[56px]" data-reveal>
              Card <span className="font-serif font-normal italic text-pulse-300">in</span>, crypto <span className="font-serif font-normal italic text-pulse-300">out</span>, one ledger.
            </h2>
            <p className="mt-5 max-w-[60ch] text-[16px] font-light leading-relaxed text-mist-300" data-reveal>
              Clients anywhere pay your .ai name by card in their own currency, or in USDT and BNB. Every invoice, quote and retainer is a Stripe document: when a crypto
              payment confirms on-chain, Pulse marks the Stripe invoice paid, so card and crypto end up in the same books.
            </p>
            <div className="mt-10 grid gap-3 md:grid-cols-3">
              {[
                { t: "Invoices and quotes", b: "Stripe Invoicing and Quotes for clients abroad. Each invoice carries a Pulse crypto link; paying it on-chain marks the invoice paid out of band." },
                { t: "Retainers", b: "Monthly retainers on Subscription Schedules: a pilot fee, then the full fee, then it ends by itself. Each month payable by card or crypto." },
                { t: "Pulse Pro", b: "Sellers pay Pulse in their own currency: a monthly fee plus a metered fee per settled payment, with launch credits, usage alerts and the customer portal." },
              ].map((f, i) => (
                <article key={f.t} data-reveal style={{ "--d": `${i * 0.12}s` } as CSSProperties} className="liquid-glass rounded-[1.25rem] p-6">
                  <h3 className="font-serif text-[28px] leading-none text-mist-50">{f.t}</h3>
                  <p className="mt-3 text-[15px] font-light leading-relaxed text-mist-300">{f.b}</p>
                </article>
              ))}
            </div>
            <div className="mt-8 flex flex-wrap gap-x-6 gap-y-3" data-reveal>
              <a href="/lab" className="group inline-flex items-center gap-2 text-[15px] font-medium text-pulse-300 hover:text-pulse-200">
                Watch a year of billing in two minutes (Billing Lab, test clocks)
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </a>
              <a href="/billing" className="group inline-flex items-center gap-2 text-[15px] font-medium text-mist-100 hover:text-mist-50">
                Bill a client abroad
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </a>
            </div>
          </div>
        </section>

        {/* ── How it works ── */}
        <section id="how" className="scroll-mt-24 border-t border-white/[0.06] py-28">
          <div className="mx-auto max-w-6xl px-4 sm:px-6">
            <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
              <h2 className="max-w-[14ch] text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[64px]" data-reveal>
                Your first <span className="font-serif font-normal italic text-pulse-300">₹10</span> takes a minute.
              </h2>
              <p className="max-w-[40ch] text-[15px] font-light leading-relaxed text-mist-300" data-reveal>
                No sign-up form, no bank details, no seed phrase. If you have a wallet, you&apos;re three taps away.
              </p>
            </div>
            <ol className="mt-14 grid gap-3 md:grid-cols-3">
              {STEPS.map((s, i) => (
                <li key={s.n} data-reveal style={{ "--d": `${i * 0.14}s` } as CSSProperties} className="rounded-[1.25rem] border border-white/[0.08] bg-ink-900/60 p-6">
                  <p className="font-serif text-[56px] leading-none text-pulse-300/90">{s.n}</p>
                  <h3 className="mt-8 text-[20px] font-semibold tracking-[-0.01em]">{s.title}</h3>
                  <p className="mt-2 text-[15px] font-light leading-relaxed text-mist-300">{s.body}</p>
                </li>
              ))}
            </ol>
            <div className="mt-14 grid grid-cols-2 gap-3 md:grid-cols-4" data-reveal>
              {[
                { node: <CountUp to={0} prefix="₹" />, l: "Protocol fee, forever" },
                { node: <CountUp to={7} />, l: "Settlement coins" },
                { node: <CountUp to={3} />, l: "Ways to pay" },
                { node: <CountUp to={1} suffix=" tap" />, l: "To share a split" },
              ].map((s) => (
                <div key={s.l} className="border-l border-white/[0.1] pl-4">
                  <p className="text-[36px] font-light leading-none text-mist-50 sm:text-[44px]">{s.node}</p>
                  <p className="mt-2 text-[13px] text-mist-400">{s.l}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── For agents ── */}
        <section id="agents" className="scroll-mt-24 border-t border-white/[0.06] py-28">
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 sm:px-6 lg:grid-cols-[1fr_1.1fr]">
            <div>
              <p className="flex items-center gap-2 text-sm text-mist-400" data-reveal>
                <Bot className="size-4" aria-hidden /> // For AI agents
              </p>
              <h2 className="mt-3 text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[56px]" data-reveal>
                People and agents, <span className="font-serif font-normal italic text-pulse-300">same rails.</span>
              </h2>
              <p className="mt-5 max-w-[44ch] text-[15px] font-light leading-relaxed text-mist-300" data-reveal>
                An AI agent pays through the Agentic Wallet CLI with the exact same transactions as the app. It always previews first and waits for
                a human &ldquo;yes&rdquo; before anything executes.
              </p>
            </div>
            <div className="liquid-glass rounded-[1.25rem] p-1.5" data-reveal>
              <div className="rounded-[1rem] bg-[#050505] p-5 font-mono text-[12.5px] leading-relaxed sm:text-[13px]">
                <div className="mb-4 flex gap-1.5" aria-hidden>
                  <span className="size-2.5 rounded-full bg-white/15" />
                  <span className="size-2.5 rounded-full bg-white/15" />
                  <span className="size-2.5 rounded-full bg-white/15" />
                </div>
                <p className="text-mist-500"># &ldquo;Pay &lt;their-name&gt;.ai ₹&lt;amount&gt;&rdquo;</p>
                <p className="mt-2 break-all text-mist-100">
                  <span className="text-pulse-300">$</span> baw contract-call preview --binanceChainId 56 --from $ME --to $HUB --value &lt;WEI&gt; --inputData $DATA
                  --json
                </p>
                <p className="mt-3 text-mist-400">→ preview ok · recipient, amount and gas shown</p>
                <p className="mt-3 text-mist-500"># only after the user says &ldquo;yes&rdquo;</p>
                <p className="mt-2 break-all text-mist-100">
                  <span className="text-pulse-300">$</span> baw contract-call execute --requestId &lt;REQUEST_ID&gt; --json
                  <span className="l-caret ml-0.5 inline-block h-4 w-2 translate-y-0.5 bg-pulse-300" aria-hidden />
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* ── Safety ── */}
        <section id="safety" className="scroll-mt-24 border-t border-white/[0.06] py-28">
          <div className="mx-auto max-w-6xl px-4 sm:px-6">
            <h2 className="max-w-[18ch] text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[56px]" data-reveal>
              Safe by <span className="font-serif font-normal italic text-pulse-300">default.</span>
            </h2>
            <div className="mt-12 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                { icon: Fingerprint, t: "Your keys stay yours", b: "Every payment is signed in your own wallet. We never see a key or seed phrase." },
                { icon: BadgeCheck, t: "Verified both sides", b: "Sender and recipient each hold a soulbound Agent ID. No anonymous drains." },
                { icon: Users, t: "No public directory", b: "Profiles are opt-in. Only people who know your .ai name can pay you." },
                { icon: Receipt, t: "Receipts anyone can check", b: "Every payment links to the chain, with a shareable receipt image." },
              ].map((c, i) => (
                <div key={c.t} data-reveal style={{ "--d": `${i * 0.1}s` } as CSSProperties} className="rounded-[1.25rem] border border-white/[0.08] p-6">
                  <c.icon className="size-5 text-pulse-300" aria-hidden />
                  <h3 className="mt-6 text-[17px] font-semibold">{c.t}</h3>
                  <p className="mt-2 text-[14px] font-light leading-relaxed text-mist-300">{c.b}</p>
                </div>
              ))}
            </div>
            <p className="mt-6 flex items-start gap-2 text-[13px] text-mist-500" data-reveal>
              <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
              Hackathon project, not audited. Use small amounts.
            </p>
          </div>
        </section>

        {/* ── CTA ── */}
        <section className="px-4 pb-24 sm:px-6">
          <div className="relative mx-auto max-w-6xl overflow-hidden rounded-[2rem] bg-pulse-400 px-6 py-16 text-ink-950 sm:px-14 sm:py-20" data-reveal>
            <svg className="pointer-events-none absolute -right-10 -top-10 size-[340px] text-ink-950/10 sm:size-[460px]" viewBox="0 0 48 48" aria-hidden>
              <circle cx="24" cy="24" r="22" fill="none" stroke="currentColor" strokeWidth="1.2" />
              <path d="M8.5 25h7.5l3.2-8.4 6 16.8 4.2-11.6 2.9 3.2h7.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <h2 className="relative max-w-[15ch] text-[40px] font-semibold leading-[0.95] tracking-[-0.03em] sm:text-[68px]">
              Split a <span className="font-serif font-normal italic">bill</span> with friends.
            </h2>
            <p className="relative mt-5 max-w-[42ch] text-[16px] leading-relaxed text-ink-950/75">Sign in, turn on payments, and share one link. That&apos;s the whole tutorial.</p>
            <Link
              href={TRY_HREF}
              className="relative mt-8 inline-flex h-12 items-center gap-2 rounded-full bg-ink-950 pl-6 pr-2 text-[15px] font-semibold text-mist-50 transition-transform duration-200 hover:scale-[1.02] active:scale-[0.98]"
            >
              Try now
              <span className="grid size-8 place-items-center rounded-full bg-pulse-400 text-ink-950">
                <ArrowUpRight className="size-4" aria-hidden />
              </span>
            </Link>
          </div>
        </section>
      </main>

      {/* ── Footer + giant wordmark ── */}
      <footer className="overflow-hidden border-t border-white/[0.06] pt-14">
        <div className="mx-auto grid max-w-6xl gap-10 px-4 sm:px-6 md:grid-cols-12">
          <div className="md:col-span-5">
            <div className="flex items-center gap-3">
              <LogoMark className="size-9" />
              <span className="text-[15px] font-semibold tracking-[0.18em]">ANCHORIUM PULSE</span>
            </div>
            <p className="mt-4 max-w-[36ch] text-[14px] font-light leading-relaxed text-mist-400">
              Pay any verified Agent ID in ₹, $ or €. Zero protocol fee, no custody, profiles strictly opt-in.
            </p>
          </div>
          {[
            { h: "Product", l: [{ t: "Try now", href: TRY_HREF }, { t: "Dashboard", href: "/dashboard" }] },
            { h: "Learn", l: [{ t: "How it works", href: "#how" }, { t: "For agents", href: "#agents" }, { t: "Safety", href: "#safety" }] },
            { h: "About", l: [{ t: "Privacy", href: "/privacy" }, { t: "Terms", href: "/terms" }, { t: "Source code", href: "https://github.com/Parth-2004/stripe-anchorium-pulse" }] },
          ].map((c) => (
            <div key={c.h} className="md:col-span-2">
              <p className="text-[13px] text-mist-500">{c.h}</p>
              <ul className="mt-3 space-y-2">
                {c.l.map((l) => (
                  <li key={l.t}>
                    <a href={l.href} className="text-[14px] text-mist-200 transition-colors hover:text-pulse-300">
                      {l.t}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="mx-auto mt-12 flex max-w-6xl flex-wrap justify-between gap-2 border-t border-white/[0.06] px-4 py-5 text-[12px] text-mist-500 sm:px-6">
          <span>Works with Binance Wallet · Settles on BNB Chain</span>
          <span>New and unaudited: use small amounts. Crypto payments can&apos;t be reversed, so check the name before paying.</span>
        </div>
        <p
          className="select-none text-center font-serif text-[min(30vw,420px)] italic leading-[0.78] tracking-[-0.04em] text-transparent [-webkit-text-stroke:1px_rgb(242_205_114_/_0.28)]"
          aria-hidden
          data-reveal
        >
          Pulse
        </p>
      </footer>
    </div>
  );
}
