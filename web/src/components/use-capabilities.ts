"use client";

import { useCallback } from "react";
import type { Capability, FrontendApi } from "@/domain/types";
import { useResource } from "./use-resource";

/**
 * Reads the optional features the Network's backend declares and returns a check for one.
 * Until the answer arrives, and whenever it cannot be read, nothing is declared, so gated
 * entry points stay hidden.
 */
export function useCapabilities(api: FrontendApi): (capability: Capability) => boolean {
  const { data, loading } = useResource(() => api.capabilities(), [api]);
  const declared = loading ? null : data;
  return useCallback((capability: Capability) => declared?.includes(capability) ?? false, [declared]);
}
