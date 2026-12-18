import type { FrontendApi, PortalApi } from "@/domain/types";
import { HttpApiClient } from "./http-client";
import { HttpPortalApiClient } from "./portal-client";

export function createFrontendApi(networkId: string): FrontendApi {
  return new HttpApiClient(networkId);
}

export function createPortalApi(): PortalApi {
  return new HttpPortalApiClient();
}
