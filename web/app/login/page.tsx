import type { Metadata } from "next";
import { AdminLoginScreen } from "@/components/admin-login-screen";

export const metadata: Metadata = { title: "登录 / Sign in" };

export default function LoginPage() {
  return <AdminLoginScreen />;
}
