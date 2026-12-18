import {
  ApiError,
  type AdminAuditPage,
  type AdminAuditQuery,
  type AdminNetworkDirectory,
  type ClaimedSession,
  type DeploymentInfo,
  type IssuedGrant,
  type NetworkDeletion,
  type PortalApi,
  type PublicNetworkDirectory,
  type Session,
  type SetupInspection,
  type SetupPurpose,
} from "@/domain/types";
import { normalizeNetworkId, validatePublicRef } from "@/domain/validation";
import {
  decodeAdminAuditPage,
  decodeAdminNetworks,
  decodeAdminSession,
  decodeApiError,
  decodeClaimedSession,
  decodeDeploymentInfo,
  decodeIssuedGrant,
  decodeNetworkDeletion,
  decodeNetworkSession,
  decodePublicNetworks,
  decodeSetupInspection,
} from "./decode";

type Fetch = typeof fetch;

export class HttpPortalApiClient implements PortalApi {
  constructor(private readonly request: Fetch = globalThis.fetch.bind(globalThis)) {}

  deploymentInfo(): Promise<DeploymentInfo> {
    return this.json("/api/public/deployment", {}, decodeDeploymentInfo);
  }

  publicNetworks(): Promise<PublicNetworkDirectory> {
    return this.json("/api/public/networks", {}, decodePublicNetworks);
  }

  adminSession(): Promise<Session> {
    return this.json("/api/admin/session", {}, decodeAdminSession);
  }

  adminLogin(password: string): Promise<Session> {
    return this.json("/api/admin/session", this.write("POST", { password }), decodeAdminSession);
  }

  adminSetup(input: { token: string; password: string }): Promise<Session> {
    return this.json("/api/admin/setup", this.write("POST", input), decodeAdminSession);
  }

  adminLogout(): Promise<void> {
    return this.empty("/api/admin/session", { method: "DELETE" });
  }

  adminNetworks(): Promise<AdminNetworkDirectory> {
    return this.json("/api/admin/networks", {}, decodeAdminNetworks);
  }

  adminAuditEvents(query: AdminAuditQuery = {}): Promise<AdminAuditPage> {
    const params = new URLSearchParams();
    if (query.types?.length) params.set("type", query.types.join(","));
    if (query.sinceMs !== undefined) params.set("since", String(query.sinceMs));
    if (query.untilMs !== undefined) params.set("until", String(query.untilMs));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const search = params.toString();
    return this.json(`/api/admin/audit${search ? `?${search}` : ""}`, {}, decodeAdminAuditPage);
  }

  createNetwork(input: { networkId: string; privateLabel: string | null }): Promise<void> {
    const networkId = this.networkId(input.networkId);
    return this.empty("/api/admin/networks", this.write("POST", { ...input, networkId }));
  }

  updateNetwork(networkId: string, input: { privateLabel: string | null; revision: number }): Promise<void> {
    return this.empty(
      this.adminNetworkPath(networkId),
      this.write("PATCH", input),
    );
  }

  setNetworkEnabled(networkId: string, enabled: boolean, revision: number): Promise<void> {
    return this.empty(
      `${this.adminNetworkPath(networkId)}/${enabled ? "enable" : "disable"}`,
      this.write("POST", { revision }),
    );
  }

  issueGrant(
    networkId: string,
    input: { purpose: SetupPurpose; adminPassword: string; revision: number },
  ): Promise<IssuedGrant> {
    return this.json(
      `${this.adminNetworkPath(networkId)}/grants`,
      this.write("POST", input),
      decodeIssuedGrant,
    );
  }

  revokeGrant(networkId: string, grantId: string, revision: number): Promise<void> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(grantId)) {
      throw new ApiError({ status: 400, code: "invalid_grant_id", message: "Invalid grant ID.", requestId: "" });
    }
    return this.empty(
      `${this.adminNetworkPath(networkId)}/grants/${grantId}`,
      this.write("DELETE", { revision }),
    );
  }

  deleteNetwork(
    networkId: string,
    input: { adminPassword: string; confirmation: string; revision: number },
  ): Promise<NetworkDeletion> {
    return this.json(this.adminNetworkPath(networkId), this.write("DELETE", {
      ...input,
      networkId: this.networkId(networkId),
    }), decodeNetworkDeletion);
  }

  loginByPublicRef(publicRef: string, password: string): Promise<Session> {
    if (!validatePublicRef(publicRef)) {
      throw new ApiError({ status: 404, code: "network_not_found", message: "Network not found.", requestId: "" });
    }
    return this.json(
      `/api/access/${publicRef}/session`,
      this.write("POST", { password }),
      decodeNetworkSession,
    );
  }

  inspectSetup(token: string): Promise<SetupInspection> {
    return this.json("/api/setup/inspect", this.write("POST", { token }), decodeSetupInspection);
  }

  claimSetup(input: { token: string; password: string; upstreamOrigin?: string; bffBearer?: string }): Promise<ClaimedSession> {
    return this.json("/api/setup/claim", this.write("POST", input), decodeClaimedSession);
  }

  resetSetup(input: { token: string; password: string }): Promise<Session> {
    return this.json("/api/setup/reset", this.write("POST", input), decodeNetworkSession);
  }

  rebindSetup(input: { token: string; currentPassword: string; upstreamOrigin: string; bffBearer: string }): Promise<Session> {
    return this.json("/api/setup/rebind", this.write("POST", input), decodeNetworkSession);
  }

  private networkId(value: string): string {
    const normalized = normalizeNetworkId(value);
    if (!normalized) {
      throw new ApiError({ status: 400, code: "invalid_network_id", message: "Invalid Network ID.", requestId: "" });
    }
    return normalized;
  }

  private adminNetworkPath(networkId: string): string {
    return `/api/admin/networks/${this.networkId(networkId)}`;
  }

  private write(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  private async response(path: string, init: RequestInit): Promise<Response> {
    if (!path.startsWith("/api/") || path.startsWith("//")) {
      throw new Error("Only same-origin /api/* requests are allowed.");
    }
    let response: Response;
    try {
      response = await this.request(path, {
        ...init,
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      throw new ApiError({ status: 0, code: "network_error", message: "Unable to reach the service.", requestId: "" });
    }
    if (!response.ok) {
      let value: unknown = null;
      try {
        value = await response.json();
      } catch {
        // Flattened below.
      }
      throw decodeApiError(response.status, value);
    }
    return response;
  }

  private async json<T>(path: string, init: RequestInit, decode: (value: unknown) => T): Promise<T> {
    const response = await this.response(path, init);
    try {
      return decode(await response.json());
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError({
        status: 502,
        code: "malformed_response",
        message: "Malformed API response.",
        requestId: "",
      });
    }
  }

  private async empty(path: string, init: RequestInit): Promise<void> {
    await this.response(path, init);
  }
}
