import type { Metadata } from "next";
import { HelperDeskPage } from "@/components/street/helper-desk-page";

export const metadata: Metadata = { title: "Helper Desk", description: "Pay shops by UPI for travelers and earn 1–2 % in BNB or USDT." };

export default function Page() {
  return <HelperDeskPage />;
}
