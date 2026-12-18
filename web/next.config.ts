import type { NextConfig } from "next";

const apiMode = process.env.NEXT_PUBLIC_API_MODE;
if (apiMode !== "mock" && apiMode !== "live") {
  throw new Error("NEXT_PUBLIC_API_MODE must be explicitly set to mock or live.");
}
if (process.env.NODE_ENV === "production" && apiMode === "mock") {
  throw new Error("Mock API mode is forbidden in production.");
}

const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
  turbopack: {
    resolveAlias: {
      "@quiet-mesh/api-runtime": apiMode === "mock"
        ? "./src/api/runtime-mock.ts"
        : "./src/api/runtime-live.ts",
    },
  },
  experimental: {
    optimizePackageImports: ["iconoir-react"],
  },
};

export default nextConfig;
