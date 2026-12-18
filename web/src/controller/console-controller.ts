import { ApiError, type FrontendApi, type IpRange, type MemberPatch, type MemberSnapshot } from "@/domain/types";
import { validateMemberPatch } from "@/domain/validation";

export const POLL_INTERVAL_MS = 15_000;

export type MutationName = "approve" | "reject" | "deauthorize" | "update" | "delete";

export type ConsoleControllerState = {
  snapshot: MemberSnapshot | null;
  initialLoading: boolean;
  refreshing: boolean;
  stale: boolean;
  error: ApiError | null;
  sessionExpired: boolean;
  mutationPending: MutationName | null;
  sessionReady: boolean;
  writesEnabled: boolean;
  autoRefresh: boolean;
};

export type ConsoleController = {
  getState(): ConsoleControllerState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
  setAutoRefresh(enabled: boolean): void;
  approve(nodeId: string, patch?: MemberPatch): Promise<void>;
  reject(nodeId: string): Promise<void>;
  deauthorize(nodeId: string): Promise<void>;
  update(nodeId: string, patch: MemberPatch): Promise<void>;
  deleteMember(nodeId: string): Promise<void>;
};

type Visibility = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

export function createConsoleController(
  api: FrontendApi,
  options: { visibility?: Visibility; usableIpRange: IpRange },
): ConsoleController {
  const visibility = options.visibility ?? (typeof document === "undefined" ? undefined : document);
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let activeRefresh: Promise<void> | null = null;
  let requestCounter = 0;
  let commitFloor = 0;
  let state: ConsoleControllerState = withWrites({
    snapshot: null,
    initialLoading: false,
    refreshing: false,
    stale: false,
    error: null,
    sessionExpired: false,
    mutationPending: null,
    sessionReady: false,
    writesEnabled: false,
    autoRefresh: true,
  });

  function withWrites(next: ConsoleControllerState): ConsoleControllerState {
    return {
      ...next,
      writesEnabled: next.snapshot !== null && next.sessionReady && !next.stale && !next.sessionExpired && next.mutationPending === null,
    };
  }

  function update(patch: Partial<ConsoleControllerState>): void {
    state = withWrites({ ...state, ...patch });
    listeners.forEach((listener) => listener());
  }

  function normalizeError(error: unknown): ApiError {
    return error instanceof ApiError
      ? error
      : new ApiError({ status: 0, code: "unexpected_error", message: "An unexpected error occurred.", requestId: "" });
  }

  async function fetchSnapshot(force = false): Promise<void> {
    if (!force && activeRefresh) return activeRefresh;
    const requestId = ++requestCounter;
    update({ initialLoading: state.snapshot === null, refreshing: state.snapshot !== null });
    const task = (async () => {
      try {
        const snapshot = await api.members();
        if (requestId >= commitFloor) update({ snapshot, stale: false, error: null, sessionExpired: false });
      } catch (reason) {
        if (requestId >= commitFloor) {
          const error = normalizeError(reason);
          update({ error, stale: state.snapshot !== null, sessionExpired: error.status === 401 });
        }
        throw reason;
      } finally {
        if (requestId >= commitFloor) update({ initialLoading: false, refreshing: false });
        if (!force) schedule();
      }
    })();
    if (!force) {
      activeRefresh = task;
      void task.finally(() => { if (activeRefresh === task) activeRefresh = null; }).catch(() => undefined);
    }
    return task;
  }

  async function loadSession(): Promise<void> {
    try {
      const session = await api.session();
      update({ sessionReady: session.authenticated, sessionExpired: !session.authenticated });
    } catch (reason) {
      const error = normalizeError(reason);
      update({ error, sessionReady: false, sessionExpired: error.status === 401 });
    }
  }

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(): void {
    clearTimer();
    if (!running || !state.autoRefresh || (visibility && visibility.visibilityState !== "visible")) return;
    timer = setTimeout(() => {
      timer = null;
      if (!visibility || visibility.visibilityState === "visible") void fetchSnapshot().catch(() => undefined);
    }, POLL_INTERVAL_MS);
  }

  async function mutate(name: MutationName, operation: () => Promise<void>): Promise<void> {
    if (!state.writesEnabled) throw new ApiError({ status: 503, code: "writes_disabled", message: "Writes are disabled until a fresh snapshot is available.", requestId: "" });
    clearTimer();
    update({ mutationPending: name, error: null });
    try {
      await operation();
      commitFloor = requestCounter + 1;
      await fetchSnapshot(true);
    } catch (reason) {
      const error = normalizeError(reason);
      update({ error, sessionExpired: error.status === 401, stale: state.stale || error.status === 0 || error.status >= 500 });
      throw error;
    } finally {
      update({ mutationPending: null });
      schedule();
    }
  }

  function member(nodeId: string) {
    return state.snapshot?.members.find((item) => item.nodeId === nodeId);
  }

  function assertPatch(patch: MemberPatch, allowEmpty: boolean): void {
    if (allowEmpty && patch.name === undefined && patch.ip === undefined) return;
    if (!validateMemberPatch(patch, options.usableIpRange)) {
      throw new ApiError({ status: 400, code: "invalid_member_update", message: "The member update is not allowed.", requestId: "" });
    }
  }

  function assertUnprotected(nodeId: string): void {
    if (member(nodeId)?.protected) {
      throw new ApiError({ status: 403, code: "protected_member", message: "This action is not allowed for a protected member.", requestId: "" });
    }
  }

  const onVisibility = (): void => {
    clearTimer();
    if (visibility?.visibilityState === "visible" && (state.autoRefresh || state.snapshot === null)) {
      void fetchSnapshot().catch(() => undefined);
    }
  };

  return {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    start() {
      if (running) return;
      running = true;
      visibility?.addEventListener("visibilitychange", onVisibility);
      void loadSession();
      if (!visibility || visibility.visibilityState === "visible") void fetchSnapshot().catch(() => undefined);
    },
    stop() {
      running = false;
      clearTimer();
      visibility?.removeEventListener("visibilitychange", onVisibility);
    },
    refresh: () => fetchSnapshot(),
    setAutoRefresh(enabled) {
      if (enabled === state.autoRefresh) return;
      update({ autoRefresh: enabled });
      clearTimer();
      if (enabled && running && (!visibility || visibility.visibilityState === "visible")) void fetchSnapshot().catch(() => undefined);
    },
    approve: (nodeId, patch = {}) => {
      assertPatch(patch, true);
      if (member(nodeId)?.protected && patch.ip !== undefined) assertUnprotected(nodeId);
      return mutate("approve", () => api.approve(nodeId, patch));
    },
    reject: (nodeId) => { assertUnprotected(nodeId); return mutate("reject", () => api.reject(nodeId)); },
    deauthorize: (nodeId) => { assertUnprotected(nodeId); return mutate("deauthorize", () => api.deauthorize(nodeId)); },
    update: (nodeId, patch) => {
      assertPatch(patch, false);
      if (member(nodeId)?.protected && patch.ip !== undefined) assertUnprotected(nodeId);
      return mutate("update", () => api.update(nodeId, patch));
    },
    deleteMember: (nodeId) => { assertUnprotected(nodeId); return mutate("delete", () => api.delete(nodeId)); },
  };
}
