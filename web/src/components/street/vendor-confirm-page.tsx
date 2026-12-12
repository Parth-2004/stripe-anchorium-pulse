"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Store, XCircle } from "lucide-react";
import { inrText } from "@/components/shop/common";
import { Button, Card, Skeleton } from "@/components/ui";
import { usePathSegment } from "@/lib/session-client";
import { streetApi } from "@/lib/street-client";

/**
 * The shopkeeper's page (no app, no sign-in): did the rupees arrive? Shows only the amount. One answer per helper;
 * it is evidence for the arbiter and never moves money by itself.
 */
export function VendorConfirmPage() {
  const token = usePathSegment(1);
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ["street", "vendor", token], enabled: !!token && token !== "_", queryFn: () => streetApi.vendorView(token as string), retry: 0 });
  const answer = useMutation({
    mutationFn: (received: boolean) => streetApi.vendorAnswer(token as string, received),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["street", "vendor", token] }),
  });

  if (!token || (token !== "_" && view.isPending)) return <Skeleton className="mx-auto h-56 max-w-md" />;
  if (token === "_" || view.isError || !view.data) {
    return (
      <Card className="mx-auto max-w-md text-center text-sm text-mist-400">{view.isError ? (view.error as Error).message : "This confirmation link isn't valid any more."}</Card>
    );
  }
  const v = view.data;
  const given = answer.data?.answer ?? v.answer;
  return (
    <Card className="mx-auto max-w-md space-y-5 text-center">
      <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-pulse-400/[0.12] text-pulse-200">
        <Store className="size-6" aria-hidden />
      </span>
      <div>
        <h1 className="text-lg font-semibold text-mist-50">Did you receive {inrText(BigInt(v.amountInrPaise))} by UPI?</h1>
        <p className="mt-1 text-sm text-mist-400">A customer paid you through Anchorium Pulse. Check your UPI app or bank SMS, then tap one answer.</p>
      </div>
      {given ? (
        <p className="flex items-center justify-center gap-2 text-sm font-medium text-mist-100">
          {given === "RECEIVED" ? <CheckCircle2 className="size-5 text-pulse-300" aria-hidden /> : <XCircle className="size-5 text-rose-300" aria-hidden />}
          {given === "RECEIVED" ? "Thanks: you said you received it." : "Thanks: you said it hasn't arrived."}
        </p>
      ) : v.open ? (
        <div className="grid gap-2">
          <Button size="lg" loading={answer.isPending && answer.variables === true} disabled={answer.isPending} onClick={() => answer.mutate(true)}>
            Yes, I received it
          </Button>
          <Button size="lg" variant="danger" loading={answer.isPending && answer.variables === false} disabled={answer.isPending} onClick={() => answer.mutate(false)}>
            No, not yet
          </Button>
        </div>
      ) : (
        <p className="text-sm text-mist-400">This payment isn&apos;t waiting for an answer any more.</p>
      )}
      {answer.isError ? <p className="text-sm text-amber-200">{(answer.error as Error).message}</p> : null}
      <p className="text-xs text-mist-500">You can answer once. Your answer only helps resolve a problem; it doesn&apos;t send or take any money.</p>
    </Card>
  );
}
