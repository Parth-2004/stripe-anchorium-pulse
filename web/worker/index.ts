import { Hono } from "hono";
import { setBindings, type Bindings } from "@/lib/bindings.server";
import { getAppConfig } from "@/lib/config.server";
import { json } from "@/lib/guard.server";
import { runWithClientScope } from "@/lib/chain.server";
import { catchUp } from "@/lib/indexer.server";
import { nonceRoute, oauthCallbackRoute, oauthStartRoute, sessionRoute, signoutRoute, walletRoute } from "./auth";
import type { Env } from "./env";
import { core } from "./routes/core";
import { upi } from "./routes/upi";
import { shop } from "./routes/shop";
import { stripe } from "./routes/stripe";
import { billing } from "./routes/billing";
import { instantCard } from "./routes/instant-card";
import { streetCheckout } from "./routes/street-checkout";
import { runStreetCron } from "@/lib/street-checkout.server";

/**
 * The Anchorium Pulse Worker (Workers Free plan).
 *
 * Every page is static HTML from `out/` (Next.js static export), served by Workers Static Assets without running this
 * code. The Worker only runs for:
 *   - /api/*                 the JSON API (this Hono app)
 *   - /pay/*, /split/*, /escrow/*, /order/*, /l/*, /vendor-confirm/*
 *                            pages with an id in the path: one prebuilt shell per route, the browser reads the id
 *   - the Cron Trigger       the event indexer, and Street Checkout upkeep (every minute)
 * See run_worker_first in wrangler.jsonc.
 */

const app = new Hono<Env>();

app.use("*", async (c, next) => {
  setBindings(c.env);
  await next();
});

// ---------- CORS for /api: our own site and CORS_ORIGINS only; other sites can't POST ----------

function allowedOrigin(origin: string, host: string | null): boolean {
  try {
    const u = new URL(origin);
    if (host && u.host === host) return true;
    const site = process.env["NEXT_PUBLIC_SITE_URL"]?.trim();
    if (site && new URL(site).origin === u.origin) return true;
    const extra = (process.env["CORS_ORIGINS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return extra.includes(u.origin);
  } catch {
    return false;
  }
}

app.use("/api/*", async (c, next) => {
  const origin = c.req.header("origin");
  if (!origin) return next();
  const ok = allowedOrigin(origin, c.req.header("host") ?? null);
  const cors: Record<string, string> = ok
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "600", Vary: "Origin" }
    : { Vary: "Origin" };
  if (c.req.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers: cors });
  if (!ok && c.req.method !== "GET" && c.req.method !== "HEAD") return json({ ok: false, error: "Cross-site request blocked" }, 403, cors);
  await next();
  for (const [k, v] of Object.entries(cors)) c.res.headers.set(k, v);
});

// ---------- auth ----------

app.get("/api/auth/session", (c) => sessionRoute(c.req.raw));
app.get("/api/auth/nonce", (c) => nonceRoute(c.req.raw));
app.get("/api/siwe-nonce", (c) => nonceRoute(c.req.raw));
app.post("/api/auth/wallet", (c) => walletRoute(c.req.raw, (p) => c.executionCtx.waitUntil(p)));
app.post("/api/auth/signout", (c) => signoutRoute(c.req.raw));
app.get("/api/auth/signin/:provider", (c) => oauthStartRoute(c.req.raw, c.req.param("provider")));
app.get("/api/auth/callback/:provider", (c) => oauthCallbackRoute(c.req.raw, c.req.param("provider"), (p) => c.executionCtx.waitUntil(p)));

app.route("/", core);
app.route("/", upi);
app.route("/", shop);
app.route("/", stripe);
app.route("/", billing);
app.route("/", instantCard);
app.route("/", streetCheckout);

app.all("/api/*", () => json({ ok: false, error: "Not found" }, 404));

// ---------- pages with an id in the path ----------

/**
 * `/pay/<name>` → the prebuilt `/pay/_` shell (and the same for split, escrow, order, l). The page reads the real id from
 * the URL in the browser. Client-side navigations ask for the route's RSC payload (`…/<id>.txt` or
 * `…/<id>/__next.*.txt`); those map to the shell's payload the same way.
 */
const SHELL_ROUTES = /^\/(pay|split|escrow|order|l|vendor-confirm)\/([^/]+)(\/.*)?$/;

app.get("*", async (c) => {
  const url = new URL(c.req.url);
  const m = SHELL_ROUTES.exec(url.pathname);
  if (!m) return c.env.ASSETS.fetch(c.req.raw);
  const [, route, idPart, rest = ""] = m;
  const shell = new URL(url);
  if (idPart.endsWith(".txt") && !rest) shell.pathname = `/${route}/_.txt`;
  else shell.pathname = `/${route}/_${rest}`;
  const res = await c.env.ASSETS.fetch(new Request(shell, c.req.raw));
  // Never let a shell response be cached under another id's URL by a shared cache.
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "public, max-age=0, must-revalidate");
  return out;
});

export default {
  fetch: (req: Request, env: Bindings, ctx: unknown) => runWithClientScope(() => app.fetch(req, env, ctx as never)),
  /**
   * Cron Trigger (every minute): Street Checkout upkeep (PII purge, draft expiry, chain catch-up, Stripe ledger
   * retries), then the event index advances a few block ranges at a time (only once the hub is set).
   */
  async scheduled(_event: unknown, env: Bindings, ctx: { waitUntil(p: Promise<unknown>): void }) {
    setBindings(env);
    const cfg = getAppConfig();
    ctx.waitUntil(runWithClientScope(() => runStreetCron(cfg)).catch((e: unknown) => console.error("[street-checkout cron]", (e as Error).message)));
    if (!cfg.hub) return;
    ctx.waitUntil(
      runWithClientScope(() => catchUp(cfg, 4)).then(
        (s) => console.log(`[indexer] block ${s.lastIndexedBlock} lag ${s.lagBlocks ?? "?"}${s.error ? ` error ${s.error}` : ""}`),
        (e: unknown) => console.error("[indexer]", (e as Error).message),
      ),
    );
  },
};
