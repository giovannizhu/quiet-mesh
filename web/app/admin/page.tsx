import type { Metadata } from "next";
import { AdminScreen } from "@/components/admin-screen";

export const metadata: Metadata = { title: "网络注册表 / Network registry" };

export default function AdminPage() {
  return <AdminScreen />;
}
