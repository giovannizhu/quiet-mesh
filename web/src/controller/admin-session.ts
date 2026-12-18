import type { PortalApi } from "@/domain/types";

const LOGIN = "/admin/login/";

export type AdminSession = {
  /** Resolves once the visitor is signed in as the Admin; otherwise leaves for the login and never settles. */
  start(): Promise<void>;
  /**
   * Passes a request's answer or failure through, except an expired Admin session: then it leaves
   * for the login and never settles. A wrong Admin password (also a 401) stays the request's failure.
   */
  guard<T>(request: Promise<T>): Promise<T>;
  /** Ends the session and goes to the login, whether or not the logout request got through. */
  logout(): Promise<void>;
};

function sessionExpired(reason: unknown): boolean {
  if (typeof reason !== "object" || reason === null || !("status" in reason) || Number(reason.status) !== 401) return false;
  return !("code" in reason) || reason.code !== "invalid_credentials";
}

const never = () => new Promise<never>(() => {});

/** The Admin pages' session: one place that decides when to send the Admin back to the login. */
export function createAdminSession(
  api: Pick<PortalApi, "adminSession" | "adminLogout">,
  navigate: (href: string) => void,
): AdminSession {
  const guard = async <T>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } catch (reason) {
      if (!sessionExpired(reason)) throw reason;
      navigate(`${LOGIN}?reason=expired`);
      return never();
    }
  };

  return {
    async start() {
      const session = await guard(api.adminSession());
      if (session.authenticated) return;
      navigate(`${LOGIN}?reason=session`);
      return never();
    },
    guard,
    async logout() {
      await api.adminLogout().catch(() => undefined);
      navigate(LOGIN);
    },
  };
}
