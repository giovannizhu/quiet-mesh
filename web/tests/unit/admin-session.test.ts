import { createAdminSession } from "@/controller";
import { ApiError, type Session } from "@/domain/types";

const signedIn = (authenticated: boolean): Session => ({ authenticated, expiresAtMs: null, context: null });
const PENDING = Symbol("pending");
const outcome = <T>(promise: Promise<T>) => Promise.race([
  promise.then((value) => ({ value }), (error: unknown) => ({ error })),
  new Promise((resolve) => setTimeout(() => resolve(PENDING), 10)),
]);

function setup(session: () => Promise<Session>) {
  const navigate = vi.fn();
  const api = { adminSession: vi.fn(session), adminLogout: vi.fn(async () => undefined) };
  return { api, navigate, session: createAdminSession(api, navigate) };
}

const expired = new ApiError({ status: 401, code: "admin_session_expired", message: "expired", requestId: "r1" });
const wrongPassword = new ApiError({ status: 401, code: "invalid_credentials", message: "wrong", requestId: "r2" });
const conflict = new ApiError({ status: 409, code: "state_conflict", message: "conflict", requestId: "r3" });

describe("admin session", () => {
  it("starts when the Admin is signed in", async () => {
    const { session, navigate } = setup(async () => signedIn(true));
    expect(await outcome(session.start())).toEqual({ value: undefined });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("sends a visitor without a session to the login, and never starts", async () => {
    const { session, navigate } = setup(async () => signedIn(false));
    expect(await outcome(session.start())).toBe(PENDING);
    expect(navigate).toHaveBeenCalledWith("/admin/login/?reason=session");
  });

  it("sends an expired session to the login, and never starts", async () => {
    const { session, navigate } = setup(async () => Promise.reject(expired));
    expect(await outcome(session.start())).toBe(PENDING);
    expect(navigate).toHaveBeenCalledWith("/admin/login/?reason=expired");
  });

  it("reports any other failure to check the session", async () => {
    const { session, navigate } = setup(async () => Promise.reject(conflict));
    expect(await outcome(session.start())).toEqual({ error: conflict });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("guards a request: passes its answer and its failures through, but leaves for the login when the session expired", async () => {
    const { session, navigate } = setup(async () => signedIn(true));
    expect(await outcome(session.guard(Promise.resolve("ok")))).toEqual({ value: "ok" });
    expect(await outcome(session.guard(Promise.reject(conflict)))).toEqual({ error: conflict });
    expect(navigate).not.toHaveBeenCalled();

    expect(await outcome(session.guard(Promise.reject(expired)))).toBe(PENDING);
    expect(navigate).toHaveBeenCalledWith("/admin/login/?reason=expired");
  });

  it("treats a wrong Admin password as the request's own failure, not an expired session", async () => {
    const { session, navigate } = setup(async () => signedIn(true));
    expect(await outcome(session.guard(Promise.reject(wrongPassword)))).toEqual({ error: wrongPassword });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("goes to the login after logging out, even when the logout request fails", async () => {
    const { session, navigate, api } = setup(async () => signedIn(true));
    api.adminLogout.mockRejectedValueOnce(new Error("offline"));
    await session.logout();
    expect(api.adminLogout).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith("/admin/login/");
  });
});
