import type { Metadata } from "next";
import { LabPage } from "@/components/billing/lab-page";

export const metadata: Metadata = { title: "Billing Lab", description: "A year of Pulse billing on Stripe, fast-forwarded with a test clock and checked invoice by invoice." };

export default function Page() {
  return <LabPage />;
}
