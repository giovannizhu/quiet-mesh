import type { Metadata } from "next";
import { AdminSetupScreen } from "@/components/admin-setup-screen";

export const metadata: Metadata = { title: "管理员设置 / Admin setup" };

export default function AdminSetupPage() {
  return <AdminSetupScreen />;
}
