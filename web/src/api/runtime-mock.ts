import type { FrontendApi, PortalApi } from "@/domain/types";
import { MockApiClient } from "./mock-client";
import { MockPortalApiClient } from "./mock-portal-client";

export function createFrontendApi(networkId: string): FrontendApi {
  return new MockApiClient("default", networkId);
}

export function createPortalApi(): PortalApi {
  return new MockPortalApiClient();
}
