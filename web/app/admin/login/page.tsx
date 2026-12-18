import type { Metadata } from "next";
import { AdminLoginScreen } from "@/components/admin-login-screen";

export const metadata: Metadata = { title: "管理员登录 / Administrator sign in" };

export default function AdminLoginPage() {
  return <AdminLoginScreen />;
}
