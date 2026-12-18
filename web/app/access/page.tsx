import type { Metadata } from "next";
import { NetworkEntryScreen } from "@/components/network-entry-screen";

export const metadata: Metadata = { title: "网络登录 / Network sign in" };

export default function AccessPage() {
  return <NetworkEntryScreen mode="access" />;
}
