import type { Metadata, Viewport } from "next";
import { Instrument_Serif } from "next/font/google";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { Providers } from "@/components/providers";
import { getAppConfig } from "@/lib/config.server";
import "./globals.css";

// Every page is prerendered at build time (static export). The app config (BSC mainnet, contract addresses) is read
// from the build environment here and baked into the HTML: scripts/cf-deploy.mjs builds with wrangler.jsonc's vars.

const inter = localFont({
  src: [
    { path: "./fonts/Inter-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/Inter-Medium.woff2", weight: "500", style: "normal" },
    { path: "./fonts/Inter-SemiBold.woff2", weight: "600", style: "normal" },
    { path: "./fonts/Inter-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-inter",
  display: "swap",
});

/** The one text face (variable, 100–900). Inter above is only for tabular numbers. */
const outfit = localFont({
  src: "./fonts/Outfit-Variable.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--font-outfit",
  display: "swap",
});

/** Display serif for the landing page's italic accents. */
const instrument = Instrument_Serif({ subsets: ["latin"], weight: "400", style: ["normal", "italic"], variable: "--font-instrument", display: "swap" });

export function generateMetadata(): Metadata {
  const base = getAppConfig().siteUrl ?? "https://stripe-anchorium-pulse.anchorium-pulse-web.workers.dev";
  return {
    metadataBase: new URL(base),
    title: { default: "Anchorium Pulse: pay any verified Agent ID in ₹, $ or €", template: "%s · Anchorium Pulse" },
    description:
      "Instant payments, smart escrow and split bills on BSC, gated to verified Agent ID holders. Fiat-labelled, settled on-chain, zero protocol fee.",
    applicationName: "Anchorium Pulse",
    openGraph: { siteName: "Anchorium Pulse", type: "website" },
    twitter: { card: "summary_large_image" },
  };
}

export const viewport: Viewport = {
  themeColor: "#0a0a0a",
  width: "device-width",
  initialScale: 1,
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  const config = getAppConfig();
  return (
    <html lang="en" className={`${inter.variable} ${outfit.variable} ${instrument.variable}`}>
      <body className="min-h-dvh font-sans text-mist-50">
        <Providers config={config}>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}
