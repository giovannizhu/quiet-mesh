import { ApiError, type FrontendApi, type MemberSnapshot, type Session } from "@/domain";
import { createConsoleController, POLL_INTERVAL_MS } from "@/controller";

const context = {
  networkId: "deadbeef00c0ffee",
  controllerNodeId: "deadbeef00",
  managedSubnet: "192.0.2.0/24",
  usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
};
const options = { usableIpRange: context.usableIpRange };

const snapshot = (observedAtMs: number, telemetry: "ok" | "unavailable" = "ok"): MemberSnapshot => ({
  observedAtMs, onlineWindowMs: 120_000, peerTelemetry: { status: telemetry }, members: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function api(members: FrontendApi["members"]): FrontendApi {
  const session = async (): Promise<Session> => ({ authenticated: true, expiresAtMs: null, context });
  return {
    session,
    login: async () => session(),
    logout: async () => undefined,
    members,
    approve: async () => undefined,
    reject: async () => undefined,
    deauthorize: async () => undefined,
    update: async () => undefined,
    delete: async () => undefined,
    changePassword: async () => session(),
    rotateBearer: async () => undefined,
    capabilities: async () => [],
    auditEvents: async () => ({ events: [], nextCursor: null, memberAudit: "available" }),
    networkConfig: async () => { throw new Error("not used"); },
    notificationChannels: async () => [],
    createNotificationChannel: async () => { throw new Error("not used"); },
    updateNotificationChannel: async () => { throw new Error("not used"); },
    deleteNotificationChannel: async () => undefined,
    testNotificationChannel: async () => ({ ok: true, reason: null }),
    updateNetworkConfig: async () => { throw new Error("not used"); },
    peers: async () => { throw new Error("not used"); },
  };
}

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
}

describe("console controller", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls every 15 seconds, pauses hidden, and refreshes immediately on visible", async () => {
    const visibility = new Visibility();
    const members = vi.fn().mockResolvedValue(snapshot(1));
    const controller = createConsoleController(api(members), { ...options, visibility });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(members).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(members).toHaveBeenCalledTimes(2);
    visibility.visibilityState = "hidden";
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(members).toHaveBeenCalledTimes(2);
    visibility.visibilityState = "visible";
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(members).toHaveBeenCalledTimes(3);
    controller.stop();
  });

  it("deduplicates concurrent refreshes", async () => {
    const pending = deferred<MemberSnapshot>();
    const members = vi.fn().mockReturnValue(pending.promise);
    const controller = createConsoleController(api(members), options);
    const first = controller.refresh();
    const second = controller.refresh();
    expect(members).toHaveBeenCalledTimes(1);
    pending.resolve(snapshot(1));
    await Promise.all([first, second]);
  });

  it("keeps the last snapshot stale and disables writes after background failure", async () => {
    const members = vi.fn().mockResolvedValueOnce(snapshot(1)).mockRejectedValueOnce(new ApiError({ status: 503, code: "unavailable", message: "down", requestId: "r" }));
    const controller = createConsoleController(api(members), options);
    await controller.refresh();
    await expect(controller.refresh()).rejects.toMatchObject({ status: 503 });
    expect(controller.getState()).toMatchObject({ snapshot: snapshot(1), stale: true, writesEnabled: false });
  });

  it("keeps writes enabled when only telemetry is unavailable", async () => {
    const controller = createConsoleController(api(async () => snapshot(1, "unavailable")), options);
    await controller.refresh();
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState()).toMatchObject({ stale: false, writesEnabled: true, sessionReady: true });
    controller.stop();
  });

  it("loads authenticated session state when it starts", async () => {
    const client = api(async () => snapshot(1));
    client.session = vi.fn().mockResolvedValue({ authenticated: true, expiresAtMs: Date.now() + 1000, context });
    const controller = createConsoleController(client, options);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState()).toMatchObject({ sessionReady: true, writesEnabled: true });
    controller.stop();
  });

  it("refetches after mutation and ignores an older GET response", async () => {
    const oldRequest = deferred<MemberSnapshot>();
    const members = vi.fn()
      .mockResolvedValueOnce(snapshot(1))
      .mockReturnValueOnce(oldRequest.promise)
      .mockResolvedValueOnce(snapshot(3));
    const client = api(members);
    client.approve = vi.fn().mockResolvedValue(undefined);
    const controller = createConsoleController(client, options);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    const oldRefresh = controller.refresh();
    await controller.approve("a1b2c3d4e5");
    expect(controller.getState().snapshot?.observedAtMs).toBe(3);
    oldRequest.resolve(snapshot(2));
    await oldRefresh;
    expect(controller.getState().snapshot?.observedAtMs).toBe(3);
    controller.stop();
  });

  it("marks a 401 as session expiry", async () => {
    const controller = createConsoleController(api(async () => { throw new ApiError({ status: 401, code: "session_expired", message: "expired", requestId: "r" }); }), options);
    await expect(controller.refresh()).rejects.toMatchObject({ status: 401 });
    expect(controller.getState()).toMatchObject({ sessionExpired: true, writesEnabled: false });
  });

  it("allows valid fixed-IP writes without a feature gate", async () => {
    const client = api(async () => snapshot(1));
    client.update = vi.fn().mockResolvedValue(undefined);
    const controller = createConsoleController(client, options);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    await controller.update("a1b2c3d4e5", { ip: "192.0.2.20" });
    expect(client.update).toHaveBeenCalledWith("a1b2c3d4e5", { ip: "192.0.2.20" });
    controller.stop();
  });
});
