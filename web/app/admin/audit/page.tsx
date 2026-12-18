import type { Metadata } from "next";
import { AdminAuditScreen } from "@/components/admin-audit-screen";

export const metadata: Metadata = { title: "注册表审计 / Registry audit" };

export default function AdminAuditPage() {
  return <AdminAuditScreen />;
}
