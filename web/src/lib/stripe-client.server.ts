import { formEncode } from "./stripe-core";

/**
 * A tiny Stripe REST client over fetch (no SDK: the Worker stays small and starts fast).
 *
 * The API version is pinned so every response has the shape this code expects, whatever the account's default is.
 * 2024-12-18.acacia has everything Pulse uses: Billing meters + meter events, credit grants and credit balance
 * summaries, billing alerts, invoice previews (create_preview), Subscription Schedules, Quotes and test clocks.
 */
function envVar(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

export const STRIPE_VERSION = "2024-12-18.acacia";
const API = "https://api.stripe.com";

export class StripeError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;
  constructor(message: string, status: number, code?: string, requestId?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export function stripeKey(): string {
  const key = envVar("STRIPE_SECRET_KEY");
  if (!key) throw new StripeError("STRIPE_SECRET_KEY is not set on this deployment.", 503, "not_configured");
  // Pulse drives test clocks and creates demo customers: it must never run against a live account.
  if (!/^(sk|rk)_test_/.test(key)) throw new StripeError("Pulse only runs with a Stripe test-mode key (sk_test_…).", 503, "live_key_refused");
  return key;
}

export function stripeConfigured(): boolean {
  try {
    stripeKey();
    return true;
  } catch {
    return false;
  }
}

type Q = Record<string, unknown>;

async function call<T>(method: "GET" | "POST" | "DELETE", path: string, params: Q = {}, idempotencyKey?: string): Promise<T> {
  const key = stripeKey();
  const body = formEncode(params).join("&");
  const url = `${API}${path}${method !== "POST" && body ? `?${body}` : ""}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_VERSION };
  if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(url, { method, headers, body: method === "POST" ? body : undefined });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const e = (json as { error?: { message?: string; code?: string } } | null)?.error;
    throw new StripeError(e?.message ?? `Stripe ${res.status}`, res.status, e?.code, res.headers.get("request-id") ?? undefined);
  }
  return json as T;
}

export const stripe = {
  get: <T>(path: string, query?: Q) => call<T>("GET", path, query),
  post: <T>(path: string, params?: Q, idempotencyKey?: string) => call<T>("POST", path, params, idempotencyKey),
  del: <T>(path: string) => call<T>("DELETE", path),
  /** Raw GET against files.stripe.com (quote PDFs). Returns the Response so the Worker can stream it. */
  async file(path: string): Promise<Response> {
    const res = await fetch(`https://files.stripe.com${path}`, { headers: { Authorization: `Bearer ${stripeKey()}`, "Stripe-Version": STRIPE_VERSION } });
    if (!res.ok) throw new StripeError(`Stripe file ${res.status}`, res.status);
    return res;
  },
};

export type List<T> = { object: "list"; data: T[]; has_more: boolean };

/** True when Stripe says the object doesn't exist (so callers can create it). */
export function isMissing(e: unknown): boolean {
  return e instanceof StripeError && (e.status === 404 || e.code === "resource_missing");
}
