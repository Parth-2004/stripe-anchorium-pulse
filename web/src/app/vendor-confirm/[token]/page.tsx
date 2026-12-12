import type { Metadata } from "next";
import { VendorConfirmPage } from "@/components/street/vendor-confirm-page";

export const metadata: Metadata = { title: "Confirm a UPI payment", robots: { index: false, follow: false } };

export const dynamicParams = false;

/** One prebuilt shell for every link: the Worker serves it for /vendor-confirm/<token>, the browser reads the token. */
export function generateStaticParams() {
  return [{ token: "_" }];
}

export default function Page() {
  return <VendorConfirmPage />;
}
