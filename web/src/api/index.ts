export type ApiMode = "mock" | "live";

export function resolveApiMode(value: string | undefined, environment: string | undefined): ApiMode {
  if (value !== "mock" && value !== "live") throw new Error("NEXT_PUBLIC_API_MODE must be explicitly set to mock or live.");
  if (environment === "production" && value === "mock") throw new Error("Mock API mode is forbidden in production.");
  return value;
}

export * from "./decode";
export * from "./http-client";
export * from "./portal-client";
