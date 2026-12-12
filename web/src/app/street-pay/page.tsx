import type { Metadata } from "next";
import { StreetPayPage } from "@/components/street/street-pay-page";

export const metadata: Metadata = { title: "Street Pay", description: "Pay any Indian shop's UPI QR with BNB or USDT, through a bonded local helper." };

export default function Page() {
  return <StreetPayPage />;
}
