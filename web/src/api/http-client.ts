import {
  ApiError,
  type AuditPage,
  type AuditQuery,
  type ConnectivitySnapshot,
  type FrontendApi,
  type MemberPatch,
  type MemberSnapshot,
  type NetworkConfigChanges,
  type NetworkConfigSnapshot,
  type NotificationChannel,
  type NotificationChannelInput,
  type NotificationChannelPatch,
  type NotificationTestResult,
  type Session,
} from "@/domain/types";
import { CHANNEL_ID_PATTERN, normalizeNodeId } from "@/domain/validation";
import {
  decodeApiError,
  decodeAuditPage,
  decodeCapabilities,
  decodeConnectivitySnapshot,
  decodeMemberSnapshot,
  decodeNetworkConfigSnapshot,
  decodeNotificationChannel,
  decodeNotificationChannels,
  decodeNotificationTestResult,
  decodeSession,
} from "./decode";

type Fetch = typeof fetch;

export class HttpApiClient implements FrontendApi {
  private readonly basePath: string;

  constructor(
    readonly networkId: string,
    private readonly request: Fetch = globalThis.fetch.bind(globalThis),
  ) {
    if (!/^[0-9a-f]{16}$/.test(networkId)) {
      throw new ApiError({ status: 400, code: "invalid_network_id", message: "Invalid Network ID.", requestId: "" });
    }
    this.basePath = `/api/network/${networkId}`;
  }

  session(): Promise<Session> {
    return this.json(`${this.basePath}/session`, {}, decodeSession);
  }

  login(password: string): Promise<Session> {
    return this.json(`${this.basePath}/session`, this.write("POST", { password }), decodeSession);
  }

  async logout(): Promise<void> {
    await this.empty(`${this.basePath}/session`, { method: "DELETE", credentials: "same-origin" });
  }

  members(): Promise<MemberSnapshot> {
    return this.json(`${this.basePath}/members`, {}, decodeMemberSnapshot);
  }

  approve(nodeId: string, patch: MemberPatch = {}): Promise<void> {
    return this.empty(`${this.memberPath(nodeId)}/approve`, this.write("POST", patch));
  }

  reject(nodeId: string): Promise<void> {
    return this.empty(`${this.memberPath(nodeId)}/reject`, this.write("POST", {}));
  }

  deauthorize(nodeId: string): Promise<void> {
    return this.empty(`${this.memberPath(nodeId)}/deauthorize`, this.write("POST", {}));
  }

  update(nodeId: string, patch: MemberPatch): Promise<void> {
    return this.empty(this.memberPath(nodeId), this.write("PATCH", patch));
  }

  delete(nodeId: string): Promise<void> {
    return this.empty(this.memberPath(nodeId), { method: "DELETE", credentials: "same-origin" });
  }

  changePassword(currentPassword: string, newPassword: string): Promise<Session> {
    return this.json(
      `${this.basePath}/settings/password`,
      this.write("PUT", { currentPassword, newPassword }),
      decodeSession,
    );
  }

  rotateBearer(currentPassword: string, bffBearer: string): Promise<void> {
    return this.empty(
      `${this.basePath}/settings/bff-bearer`,
      this.write("PUT", { currentPassword, bffBearer }),
    );
  }

  capabilities(): Promise<string[]> {
    return this.json(`${this.basePath}/capabilities`, {}, decodeCapabilities);
  }

  auditEvents(query: AuditQuery = {}): Promise<AuditPage> {
    const params = new URLSearchParams();
    if (query.types?.length) params.set("type", query.types.join(","));
    if (query.sinceMs !== undefined) params.set("since", String(query.sinceMs));
    if (query.untilMs !== undefined) params.set("until", String(query.untilMs));
    if (query.nodeId !== undefined) {
      const nodeId = normalizeNodeId(query.nodeId);
      if (!nodeId) throw new ApiError({ status: 400, code: "invalid_node_id", message: "Invalid Node ID.", requestId: "" });
      params.set("nodeId", nodeId);
    }
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const search = params.toString();
    return this.json(`${this.basePath}/audit${search ? `?${search}` : ""}`, {}, decodeAuditPage);
  }

  networkConfig(): Promise<NetworkConfigSnapshot> {
    return this.json(`${this.basePath}/config`, {}, decodeNetworkConfigSnapshot);
  }

  notificationChannels(): Promise<NotificationChannel[]> {
    return this.json(`${this.basePath}/notifications`, {}, decodeNotificationChannels);
  }

  createNotificationChannel(input: NotificationChannelInput): Promise<NotificationChannel> {
    return this.json(
      `${this.basePath}/notifications`,
      this.write("POST", input),
      decodeNotificationChannel,
    );
  }

  updateNotificationChannel(channelId: string, patch: NotificationChannelPatch): Promise<NotificationChannel> {
    return this.json(this.channelPath(channelId), this.write("PATCH", patch), decodeNotificationChannel);
  }

  deleteNotificationChannel(channelId: string): Promise<void> {
    return this.empty(this.channelPath(channelId), { method: "DELETE", credentials: "same-origin" });
  }

  testNotificationChannel(channelId: string): Promise<NotificationTestResult> {
    return this.json(
      `${this.channelPath(channelId)}/test`,
      { method: "POST", credentials: "same-origin" },
      decodeNotificationTestResult,
    );
  }

  private channelPath(channelId: string): string {
    if (!CHANNEL_ID_PATTERN.test(channelId)) {
      throw new ApiError({ status: 400, code: "invalid_channel_id", message: "Invalid channel ID.", requestId: "" });
    }
    return `${this.basePath}/notifications/${channelId}`;
  }

  updateNetworkConfig(expectedRevision: string, changes: NetworkConfigChanges): Promise<NetworkConfigSnapshot> {
    return this.json(`${this.basePath}/config`, this.write("PATCH", { expectedRevision, ...changes }), decodeNetworkConfigSnapshot);
  }

  peers(): Promise<ConnectivitySnapshot> {
    return this.json(`${this.basePath}/peers`, {}, decodeConnectivitySnapshot);
  }

  private memberPath(nodeId: string): string {
    const normalized = normalizeNodeId(nodeId);
    if (!normalized) throw new ApiError({ status: 400, code: "invalid_node_id", message: "Invalid Node ID.", requestId: "" });
    return `${this.basePath}/members/${normalized}`;
  }

  private write(method: string, body: unknown): RequestInit {
    return { method, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  }

  private async response(path: string, init: RequestInit): Promise<Response> {
    if (!path.startsWith("/api/") || path.startsWith("//")) throw new Error("Only same-origin /api/* requests are allowed.");
    let response: Response;
    try {
      response = await this.request(path, { ...init, credentials: "same-origin", cache: "no-store" });
    } catch {
      throw new ApiError({ status: 0, code: "network_error", message: "Unable to reach the service.", requestId: "" });
    }
    if (!response.ok) {
      let value: unknown = null;
      try { value = await response.json(); } catch { /* flattened below */ }
      throw decodeApiError(response.status, value);
    }
    return response;
  }

  private async json<T>(path: string, init: RequestInit, decode: (value: unknown) => T): Promise<T> {
    const response = await this.response(path, init);
    let value: unknown;
    try { value = await response.json(); } catch { throw new ApiError({ status: 502, code: "malformed_response", message: "Malformed API response.", requestId: "" }); }
    return decode(value);
  }

  private async empty(path: string, init: RequestInit): Promise<void> {
    await this.response(path, init);
  }
}
