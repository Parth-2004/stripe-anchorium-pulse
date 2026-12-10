import type { Metadata } from "next";
import { BillingPage } from "@/components/billing/billing-page";

export const metadata: Metadata = { title: "Billing", description: "Invoices, quotes and retainers for clients abroad, payable by card on Stripe or in crypto, and your Pulse Pro plan." };

export default function Page() {
  return <BillingPage />;
}
