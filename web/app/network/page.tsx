import type { Metadata } from "next";
import { NetworkEntryScreen } from "@/components/network-entry-screen";

export const metadata: Metadata = { title: "成员控制台 / Member console" };

export default function NetworkPage() {
  return <NetworkEntryScreen mode="network" />;
}
