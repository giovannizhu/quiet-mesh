import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { InsecureHttpBanner } from "@/components/insecure-http-banner";
import { AppProviders, themeBootstrapScript } from "@/components/providers";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "静域 · Quiet Mesh", template: "%s · Quiet Mesh" },
  description: "A calm, bilingual directory and administration console for private ZeroTier networks.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#FAFAFA" },
    { media: "(prefers-color-scheme: dark)", color: "#0C0D0E" },
  ],
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrapScript }} />
      </head>
      <body>
        <AppProviders>
          <InsecureHttpBanner />
          {children}
        </AppProviders>
      </body>
    </html>
  );
}
