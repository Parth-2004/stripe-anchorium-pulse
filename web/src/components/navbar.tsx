"use client";

import { FlaskConical, HandCoins, HeartHandshake, LayoutGrid, Receipt, ScanLine, ShoppingBag, Terminal, UserRound, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useApp } from "./app-context";
import { LogoMark } from "./logo";
import { useUi } from "./providers";
import { cx } from "./ui";

// Build-time flag, declared in this module so the minifier folds it and drops the dead branch (and its strings).
/** Which chain this page talks to, as a dot and a label (ember = local test chain). */
export function NetworkBadge({ className }: { className?: string }) {
  const { cfg } = useApp();
  const test = cfg.mode !== "mainnet";
  const label = (process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") ? "BNB Smart Chain" : (!(process.env.NEXT_PUBLIC_CHAIN_MODE === "mainnet") && cfg.mode === "local") ? "Local Anvil ₹0 Mode" : cfg.mode === "testnet" ? "Staging · test network" : "BNB Smart Chain";
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-[13px] text-mist-200", className)}>
      <span className={cx("size-1.5 rounded-full", test ? "bg-ember-400" : "bg-bronze-300")} aria-hidden />
      {label}
    </span>
  );
}

type NavLink = { href: string; label: string; icon: LucideIcon; match: string[] };

const LINKS: NavLink[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutGrid, match: ["/dashboard"] },
  { href: "/orders", label: "Orders", icon: ShoppingBag, match: ["/orders", "/order", "/l"] },
  { href: "/street-pay", label: "Street Pay", icon: ScanLine, match: ["/street-pay"] },
  { href: "/helper-desk", label: "Helper Desk", icon: HandCoins, match: ["/helper-desk"] },
  { href: "/billing", label: "Billing", icon: Receipt, match: ["/billing"] },
  { href: "/lab", label: "Billing Lab", icon: FlaskConical, match: ["/lab"] },
  { href: "/sponsor", label: "Sponsor Desk", icon: HeartHandshake, match: ["/sponsor"] },
  { href: "/profile", label: "Profile", icon: UserRound, match: ["/profile"] },
];

/** Rail order as in the design: dashboard, orders, sponsor desk, profile. */
const RAIL: NavLink[] = LINKS;

function isActive(pathname: string, match: string[]): boolean {
  return match.some((m) => (m === "/" ? pathname === "/" : pathname === m || pathname.startsWith(`${m}/`)));
}

function RailTip({ children }: { children: string }) {
  return (
    <span
      className="pointer-events-none absolute left-full top-1/2 z-10 ml-3 -translate-y-1/2 whitespace-nowrap rounded-md border border-white/10 bg-ink-800 px-2 py-1 text-xs font-medium text-mist-50 opacity-0 shadow-float transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
      aria-hidden
    >
      {children}
    </span>
  );
}

const railItem = "group relative grid size-11 place-items-center rounded-xl transition-colors duration-150";

/** Desktop navigation: a slim icon rail. The current page gets a gold bar and a gold icon. */
export function SideRail() {
  const { openGuide } = useUi();
  const pathname = usePathname();
  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-[76px] flex-col items-center border-r border-white/[0.06] bg-ink-950 py-4 lg:flex">
      <Link href="/dashboard" aria-label="Anchorium Pulse dashboard" className="rounded-full">
        <LogoMark className="size-10" />
      </Link>
      <nav aria-label="Main" className="mt-8 flex flex-col items-center gap-1.5">
        {RAIL.map((item) => {
          const { href, label, icon: Icon, match } = item;
          const active = isActive(pathname, match);
          return (
            <Link
              key={href}
              href={href}
              aria-label={label}
              aria-current={active ? "page" : undefined}
              className={cx(railItem, active ? "bg-white/[0.07] text-pulse-300" : "text-mist-400 hover:bg-white/[0.04] hover:text-mist-100")}
            >
              {active ? <span className="absolute -left-[16px] top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-pulse-400" aria-hidden /> : null}
              <Icon className="size-5" aria-hidden />
              <RailTip>{label}</RailTip>
            </Link>
          );
        })}
      </nav>
      <button
        type="button"
        onClick={openGuide}
        aria-label="AI Agent CLI & Dev Mode Guide"
        className={cx(railItem, "mt-auto text-mist-400 hover:bg-white/[0.04] hover:text-mist-100")}
      >
        <Terminal className="size-5" aria-hidden />
        <RailTip>AI Agent CLI &amp; Dev Mode Guide</RailTip>
      </button>
    </aside>
  );
}

/** Phone navigation: a tab bar docked to the bottom edge, so no destination hides behind a sideways scroll. */
export function MobileTabBar() {
  const { openGuide } = useUi();
  const pathname = usePathname();
  const item = "flex min-w-0 flex-1 flex-col items-center justify-center gap-1 whitespace-nowrap pb-1.5 pt-2 text-[11px] font-medium transition-colors";
  return (
    <nav
      aria-label="Main mobile"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-white/[0.08] bg-ink-950/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md lg:hidden"
    >
      <div className="mx-auto flex max-w-lg">
        {LINKS.filter((l) => l.href !== "/lab" && l.href !== "/sponsor" && l.href !== "/helper-desk").map(({ href, label, icon: Icon, match }) => {
          const active = isActive(pathname, match);
          return (
            <Link key={href} href={href} aria-current={active ? "page" : undefined} className={cx(item, active ? "text-mist-50" : "text-mist-500 hover:text-mist-200")}>
              <Icon className={cx("size-5", active && "text-pulse-400")} aria-hidden />
              {label}
            </Link>
          );
        })}
        <button type="button" onClick={openGuide} className={cx(item, "text-mist-500 hover:text-mist-200")}>
          <Terminal className="size-5" aria-hidden />
          CLI
        </button>
      </div>
    </nav>
  );
}

/** Network and the agent guide: one quiet line under the top bar. */
export function MetaChips() {
  const { openGuide } = useUi();
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
      <NetworkBadge />
      <button
        type="button"
        onClick={openGuide}
        className="-mx-2 hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] text-mist-300 transition-colors hover:bg-white/[0.05] hover:text-mist-50 md:inline-flex"
      >
        <Terminal className="size-4 text-mist-400" aria-hidden /> AI Agent CLI &amp; Dev Mode Guide
      </button>
      <span className="ml-auto hidden shrink-0 text-[13px] text-mist-500 lg:inline">Zero protocol fee · No yield · No custody</span>
    </div>
  );
}
