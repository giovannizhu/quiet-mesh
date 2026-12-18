"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { createFrontendApi, createPortalApi } from "@quiet-mesh/api-runtime";
import type { FrontendApi, PortalApi } from "@/domain/types";

/** How screens get their API clients; the build picks the live or mock runtime, tests pass their own. */
export type ApiFactories = {
  portal: () => PortalApi;
  frontend: (networkId: string) => FrontendApi;
};

const RUNTIME: ApiFactories = { portal: createPortalApi, frontend: createFrontendApi };
const ApiContext = createContext<ApiFactories>(RUNTIME);

/** Overrides some of the API factories for everything below; the rest stay the runtime's. */
export function ApiProvider({ factories, children }: { factories?: Partial<ApiFactories>; children: ReactNode }) {
  const portal = factories?.portal ?? RUNTIME.portal;
  const frontend = factories?.frontend ?? RUNTIME.frontend;
  const value = useMemo(() => ({ portal, frontend }), [portal, frontend]);
  return <ApiContext.Provider value={value}>{children}</ApiContext.Provider>;
}

/** The portal API client for this screen, created once while it is mounted. */
export function usePortalApi(): PortalApi {
  const { portal } = useContext(ApiContext);
  return useMemo(() => portal(), [portal]);
}

/** The Network API client for `networkId`, created again only when the Network changes. */
export function useFrontendApi(networkId: string): FrontendApi {
  const { frontend } = useContext(ApiContext);
  return useMemo(() => frontend(networkId), [frontend, networkId]);
}

/** For a screen that only learns which Network it talks to while handling an event. */
export function useFrontendApiFactory(): (networkId: string) => FrontendApi {
  return useContext(ApiContext).frontend;
}
