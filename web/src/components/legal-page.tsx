import Link from "next/link";
import type { ReactNode } from "react";
import { LogoMark } from "./logo";

/** Plain reading layout for /privacy and /terms (no app chrome, readable on phones, linked from Google's consent screen). */
export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-ink-950 px-4 pb-16 pt-6 sm:px-6">
      <div className="mx-auto max-w-2xl">
        <Link href="/" className="inline-flex items-center gap-2.5" aria-label="Anchorium Pulse home">
          <LogoMark className="size-8" />
          <span className="text-sm font-semibold tracking-[0.18em] text-mist-50">ANCHORIUM PULSE</span>
        </Link>
        <h1 className="mt-10 text-[32px] font-semibold leading-tight tracking-[-0.02em] text-mist-50 sm:text-[40px]">{title}</h1>
        <p className="mt-2 text-sm text-mist-500">Last updated {updated}</p>
        <div className="legal mt-8 space-y-5 text-[15px] leading-relaxed text-mist-300 [&_h2]:mt-10 [&_h2]:text-[18px] [&_h2]:font-semibold [&_h2]:text-mist-50 [&_li]:ml-5 [&_li]:list-disc [&_li]:pl-1 [&_strong]:text-mist-50 [&_ul]:space-y-2">
          {children}
        </div>
        <footer className="mt-14 flex flex-wrap gap-x-5 gap-y-2 border-t border-white/[0.08] pt-6 text-sm text-mist-400">
          <Link href="/" className="hover:text-mist-50">
            Home
          </Link>
          <Link href="/privacy" className="hover:text-mist-50">
            Privacy
          </Link>
          <Link href="/terms" className="hover:text-mist-50">
            Terms
          </Link>
          <a href="https://github.com/Parth-2004/stripe-anchorium-pulse" className="hover:text-mist-50">
            Source code
          </a>
        </footer>
      </div>
    </div>
  );
}
