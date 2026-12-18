import type { Metadata } from "next";
import { SetupScreen } from "@/components/setup-screen";

export const metadata: Metadata = { title: "一次性设置 / One-time setup" };

export default function SetupPage() {
  return <SetupScreen />;
}
