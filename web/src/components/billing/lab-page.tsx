"use client";

import { FastForward, FlaskConical, Play, RotateCcw, StepForward, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/toast";
import { Button, Card, Pill, Skeleton } from "@/components/ui";
import { LAB, formatMoney, type AuditLine } from "@/lib/billing-model";
import { apiJson } from "@/lib/shop-client";
import { Check, InvoiceStatus, Money, StripeId, StripeTags, date } from "./shared";

type InvoiceV = { id: string; number: string | null; status: string; currency: string; total: number; created: number; hostedUrl: string | null; payments: number; credit: number; paidOutOfBand: boolean; settlement: string | null; lines: { description: string | null; amount: number; quantity: number | null }[] };
type LabState = {
  lab: string;
  clock: { status: string; frozenTime: number; epoch: number; month: number; done: boolean };
  seller: { id: string; name: string; subscription: string | null; plan: string | null; credits: { currency: string; value: number } | null };
  client: { id: string; name: string };
  next: InvoiceV | null;
  scaleWhatIf: InvoiceV | null;
  proInvoices: InvoiceV[];
  retainerInvoices: InvoiceV[];
  audit: { pro: (AuditLine & { payments?: number | null })[]; retainer: AuditLine[]; checked: number; mismatches: number };
};
type StartResult = { lab: string; objects: { label: string; id: string }[] };

const SLOT = "ap.lab.v1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function useLabId(): [string | null, (id: string | null) => void] {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("lab");
    setId(fromUrl ?? localStorage.getItem(SLOT));
  }, []);
  const set = useCallback((v: string | null) => {
    setId(v);
    if (v) localStorage.setItem(SLOT, v);
    else localStorage.removeItem(SLOT);
    const u = new URL(window.location.href);
    if (v) u.searchParams.set("lab", v);
    else u.searchParams.delete("lab");
    window.history.replaceState(null, "", u.toString());
  }, []);
  return [id, set];
}

export function LabPage() {
  const toast = useToast();
  const [labId, setLabId] = useLabId();
  const [state, setState] = useState<LabState | null>(null);
  const [created, setCreated] = useState<StartResult["objects"] | null>(null);
  const [busy, setBusy] = useState<null | "start" | "step" | "run" | "delete">(null);
  const [log, setLog] = useState<string[]>([]);
  const stop = useRef(false);

  const load = useCallback(async (id: string) => {
    const s = await apiJson<LabState>(`/api/lab/${id}`);
    setState(s);
    return s;
  }, []);

  useEffect(() => {
    if (!labId) return;
    load(labId).catch((e) => {
      toast({ kind: "error", title: "Couldn't open this lab", body: (e as Error).message });
      setLabId(null);
    });
  }, [labId, load, setLabId, toast]);

  const waitReady = async (id: string): Promise<LabState> => {
    for (let i = 0; i < 90; i++) {
      const s = await load(id);
      if (s.clock.status === "ready") return s;
      await sleep(2500);
    }
    throw new Error("The test clock is taking unusually long. Refresh in a minute.");
  };

  const start = async () => {
    setBusy("start");
    setLog([]);
    try {
      const r = await apiJson<StartResult>("/api/lab", { body: {} });
      setCreated(r.objects);
      setLabId(r.lab);
      await load(r.lab);
    } catch (e) {
      toast({ kind: "error", title: "Couldn't start the lab", body: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const oneStep = async (id: string): Promise<boolean> => {
    type Step = { month: number; reported: number; settled: { id: string; rail: string }[]; done: boolean; pending?: boolean };
    let r = await apiJson<Step>(`/api/lab/${id}/step`, { body: {} });
    // The server moves the clock only once Stripe has counted this month's meter events; until then it says `pending`.
    for (let tries = 0; r.pending && tries < 20; tries++) {
      setLog((l) => [...l.filter((x) => !x.startsWith("Waiting for Stripe")), `Waiting for Stripe to count month ${r.month + 1}'s ${r.reported} meter events…`]);
      await new Promise((res) => setTimeout(res, 4000));
      r = await apiJson<Step>(`/api/lab/${id}/step`, { body: {} });
    }
    if (r.pending) throw new Error("Stripe hasn't counted this month's meter events yet. Try the step again in a minute.");
    setLog((l) => l.filter((x) => !x.startsWith("Waiting for Stripe")));
    const settled = r.settled.map((s) => (s.rail === "card" ? "a retainer invoice by card" : "a retainer invoice in USDT (paid out of band)")).join(", ");
    setLog((l) => [
      ...l,
      r.done
        ? `Year closed.${settled ? ` Northwind settled ${settled}.` : ""}`
        : `Month ${r.month + 1}: metered ${r.reported} settled payments for Lena${settled ? `; Northwind paid ${settled}` : ""}; clock advancing one month…`,
    ]);
    if (!r.done) await waitReady(id);
    else await load(id);
    return r.done;
  };

  const step = async () => {
    if (!labId) return;
    setBusy("step");
    try {
      await oneStep(labId);
    } catch (e) {
      toast({ kind: "error", title: "That step failed", body: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const runAll = async () => {
    if (!labId) return;
    setBusy("run");
    stop.current = false;
    try {
      let s = await waitReady(labId);
      while (!s.clock.done && !stop.current) {
        await oneStep(labId);
        s = await load(labId);
      }
      if (s.clock.done && !stop.current) await oneStep(labId); // settle the last retainer month
    } catch (e) {
      toast({ kind: "error", title: "The run stopped", body: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!labId) return;
    setBusy("delete");
    try {
      await apiJson(`/api/lab/${labId}`, { method: "DELETE" });
    } catch {
      /* already gone */
    }
    setLabId(null);
    setState(null);
    setCreated(null);
    setLog([]);
    setBusy(null);
  };

  return (
    <div className="space-y-6">
      <header className="space-y-3">
        <Pill tone="pulse">
          <FlaskConical className="size-3.5" aria-hidden /> Stripe test mode
        </Pill>
        <h1 className="text-[28px] font-semibold leading-tight text-mist-50 sm:text-[32px]">Billing Lab: a year of Pulse in two minutes</h1>
        <p className="max-w-3xl text-[15px] leading-relaxed text-mist-300">
          Lena runs <span className="text-mist-50">lena.ai</span>, a design studio in Berlin. She pays Pulse Pro in euros: a monthly fee plus a small fee per payment Pulse settles for
          her, card or crypto. Her client Northwind Studio in Austin pays her a dollar retainer: three pilot months at $800, then $1,200. Some months Northwind pays by card,
          some months in USDT through a Pulse link. A Stripe test clock runs the whole year, and every invoice Stripe produces is checked against the plan and the contract.
        </p>
        <StripeTags tags={["Test clocks", "Billing meters", "Credit grants", "Billing alerts", "Subscriptions", "Subscription Schedules", "Invoice previews", "Invoicing", "Paid out of band", "Multi-currency prices"]} />
      </header>

      {!labId ? (
        <Card className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-mist-50">Start a lab</h2>
            <p className="mt-1 text-sm text-mist-400">Creates a test clock, both customers, Lena&apos;s Pro subscription with launch credits, and Northwind&apos;s retainer schedule. About 15 seconds.</p>
          </div>
          <Button onClick={start} loading={busy === "start"}>
            <Play className="size-4" aria-hidden /> Start the lab
          </Button>
        </Card>
      ) : !state ? (
        <Skeleton className="h-64" />
      ) : (
        <LabView state={state} created={created} log={log} busy={busy} onStep={step} onRun={runAll} onStop={() => (stop.current = true)} onDelete={remove} onRestart={start} />
      )}
    </div>
  );
}

function LabView({ state, created, log, busy, onStep, onRun, onStop, onDelete, onRestart }: { state: LabState; created: StartResult["objects"] | null; log: string[]; busy: string | null; onStep: () => void; onRun: () => void; onStop: () => void; onDelete: () => void; onRestart: () => void }) {
  const s = state;
  const month = Math.min(s.clock.month, LAB.months);
  const pct = Math.round((month / LAB.months) * 100);
  return (
    <div className="space-y-6">
      <div className="grid gap-3 lg:grid-cols-3">
        <Card className="space-y-4 lg:col-span-2">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-[13px] text-mist-400">Test clock</p>
              <p className="tabular mt-1 text-2xl font-light text-mist-50">{date(s.clock.frozenTime)}</p>
              <p className="mt-1 text-sm text-mist-400">
                Month {Math.min(month + 1, LAB.months)} of {LAB.months} · <StripeId id={s.lab} />
              </p>
            </div>
            <Pill tone={s.clock.status === "ready" ? "pulse" : "amber"}>{s.clock.status === "ready" ? (s.clock.done ? "Year complete" : "Ready") : "Advancing…"}</Pill>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
            <div className="h-full rounded-full bg-pulse-400 transition-all duration-700" style={{ width: `${pct}%` }} />
          </div>
          <div className="flex flex-wrap gap-2">
            {busy === "run" ? (
              <Button variant="secondary" onClick={onStop}>
                Stop after this month
              </Button>
            ) : (
              <Button onClick={onRun} disabled={!!busy || (s.clock.done && s.audit.retainer.every((r) => r.status === "paid"))}>
                <FastForward className="size-4" aria-hidden /> Run the whole year
              </Button>
            )}
            <Button variant="secondary" onClick={onStep} loading={busy === "step"} disabled={!!busy && busy !== "step"}>
              <StepForward className="size-4" aria-hidden /> {s.clock.done ? "Settle the last month" : "Advance one month"}
            </Button>
            <Button variant="ghost" onClick={onRestart} disabled={!!busy}>
              <RotateCcw className="size-4" aria-hidden /> New lab
            </Button>
            <Button variant="ghost" onClick={onDelete} loading={busy === "delete"} disabled={!!busy && busy !== "delete"}>
              <Trash2 className="size-4" aria-hidden /> Delete
            </Button>
          </div>
          {log.length ? (
            <ol className="max-h-40 space-y-1 overflow-y-auto border-t border-white/[0.06] pt-3 text-[13px] text-mist-300">
              {log.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ol>
          ) : null}
        </Card>

        <Card className="space-y-3">
          <p className="text-[13px] text-mist-400">Audit</p>
          <p className="tabular text-[40px] font-light leading-none text-mist-50">
            {s.audit.checked}
            <span className="text-lg text-mist-500"> / {s.audit.pro.length + s.audit.retainer.length}</span>
          </p>
          <p className="text-sm text-mist-300">invoices checked against the plan and the contract</p>
          {s.audit.checked ? (
            s.audit.mismatches ? <Pill tone="rose">{s.audit.mismatches} mismatch{s.audit.mismatches === 1 ? "" : "es"}</Pill> : <Pill tone="pulse">Every invoice matches</Pill>
          ) : (
            <Pill>Nothing billed yet</Pill>
          )}
        </Card>
      </div>

      {created ? (
        <Card className="space-y-3">
          <h2 className="text-base font-semibold text-mist-50">Created in Stripe</h2>
          <ul className="grid gap-2 sm:grid-cols-2">
            {created.map((o) => (
              <li key={o.id + o.label} className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] px-3 py-2 text-sm text-mist-200">
                <span>{o.label}</span>
                <StripeId id={o.id} />
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-mist-50">Lena&apos;s next Pulse invoice</h2>
              <p className="text-sm text-mist-400">Live invoice preview: this month&apos;s metered payments, minus launch credits left.</p>
            </div>
            <StripeId id={s.seller.subscription} />
          </div>
          {s.next ? (
            <>
              <ul className="space-y-1.5 text-sm">
                {s.next.lines.map((l, i) => (
                  <li key={i} className="flex justify-between gap-3 text-mist-300">
                    <span>{l.description}</span>
                    <Money minor={l.amount} currency={s.next!.currency} />
                  </li>
                ))}
                {s.next.credit ? (
                  <li className="flex justify-between gap-3 text-pulse-200">
                    <span>Launch credits applied</span>
                    <span className="tabular">−{formatMoney(s.next.credit, s.next.currency)}</span>
                  </li>
                ) : null}
              </ul>
              <div className="flex items-baseline justify-between border-t border-white/[0.06] pt-3">
                <span className="text-sm text-mist-400">Total due at renewal</span>
                <Money minor={s.next.total} currency={s.next.currency} className="text-xl text-mist-50" />
              </div>
              {s.scaleWhatIf ? (
                <p className="text-[13px] text-mist-400">
                  What if Lena moved to Scale? Same usage, invoice preview: <Money minor={s.scaleWhatIf.total} currency={s.scaleWhatIf.currency} className="text-mist-100" />.
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-mist-500">{s.clock.status === "ready" ? "No upcoming invoice." : "Previews are back when the clock stops."}</p>
          )}
          <p className="text-[13px] text-mist-400">
            Launch credits left: {s.seller.credits ? <Money minor={s.seller.credits.value} currency={s.seller.credits.currency} className="text-mist-100" /> : "–"}
          </p>
        </Card>

        <Card className="space-y-2">
          <h2 className="text-base font-semibold text-mist-50">How each piece maps to Stripe</h2>
          <ul className="space-y-2 text-sm leading-relaxed text-mist-300">
            <li><span className="text-mist-50">Pulse Pro</span>: a subscription with a EUR platform fee and a metered price on the <span className="text-mist-50">settled payments</span> meter. One price, seven currencies via currency options.</li>
            <li><span className="text-mist-50">Launch credits</span>: a promotional credit grant that only covers metered usage, used up over the first months.</li>
            <li><span className="text-mist-50">Usage alert</span>: a billing alert fires when Lena passes 40 payments.</li>
            <li><span className="text-mist-50">Retainer</span>: a Subscription Schedule with a pilot phase and a full phase that ends by itself.</li>
            <li><span className="text-mist-50">Crypto months</span>: the invoice is marked paid out of band, with the settlement written on it, so Stripe is the ledger for card and crypto alike.</li>
          </ul>
        </Card>
      </div>

      <AuditTable title="Lena's Pulse Pro invoices (EUR)" sub="Expected = platform fee + last month's payments × €0.23 − launch credits left" rows={s.audit.pro} invoices={s.proInvoices} />
      <AuditTable title="Northwind's retainer invoices to Lena (USD)" sub="Expected = the schedule in the contract: $800 × 3 pilot months, then $1,200 × 9" rows={s.audit.retainer} invoices={s.retainerInvoices} />
    </div>
  );
}

function AuditTable({ title, sub, rows, invoices }: { title: string; sub: string; rows: (AuditLine & { payments?: number | null })[]; invoices: InvoiceV[] }) {
  const byId = new Map(invoices.map((i) => [i.id, i]));
  return (
    <Card className="space-y-3 overflow-x-auto">
      <div>
        <h2 className="text-base font-semibold text-mist-50">{title}</h2>
        <p className="text-sm text-mist-400">{sub}</p>
      </div>
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead className="text-[13px] text-mist-500">
          <tr>
            <th className="py-2 pr-3 font-medium"> </th>
            <th className="py-2 pr-3 font-medium">Invoice</th>
            <th className="py-2 pr-3 font-medium">Detail</th>
            <th className="py-2 pr-3 text-right font-medium">Expected</th>
            <th className="py-2 pr-3 text-right font-medium">Stripe billed</th>
            <th className="py-2 pr-3 font-medium">Status</th>
            <th className="py-2 font-medium">Stripe</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.05]">
          {rows.map((r) => {
            const inv = r.invoice ? byId.get(r.invoice) : undefined;
            return (
              <tr key={r.label} className={r.actual === null ? "text-mist-500" : "text-mist-200"}>
                <td className="py-2 pr-3">
                  <Check ok={r.ok} pending={r.actual === null} />
                </td>
                <td className="py-2 pr-3">{r.label}</td>
                <td className="py-2 pr-3 text-[13px] text-mist-400">{r.note}</td>
                <td className="py-2 pr-3 text-right">
                  <Money minor={r.expected} currency={r.currency} />
                </td>
                <td className="py-2 pr-3 text-right">
                  <Money minor={r.actual} currency={r.currency} className={r.actual !== null && !r.ok ? "text-rose-200" : undefined} />
                </td>
                <td className="py-2 pr-3">{inv ? <InvoiceStatus status={inv.status} outOfBand={inv.paidOutOfBand} /> : null}</td>
                <td className="py-2">{r.invoice ? <StripeId id={r.invoice} /> : null}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}
