import { describeAdminError, describeApiError } from "@/components/error-copy";
import { networkEntryErrorKey } from "@/components/network-entry-screen";
import { setupInspectionErrorKey, setupSubmissionErrorKey } from "@/components/setup-screen";
import { ApiError } from "@/domain";

describe("member mutation error copy", () => {
  it("distinguishes an occupied IP from a general state conflict", () => {
    const error = new ApiError({
      status: 409,
      code: "ip_conflict",
      message: "ip is assigned to another member",
      requestId: "req-ip",
    });

    expect(describeApiError(error)).toEqual({
      key: "error.ipConflict",
      requestId: "req-ip",
    });
  });
});

describe("entry and setup error boundaries", () => {
  const error = (status: number, code: string) => new ApiError({
    status,
    code,
    message: code,
    requestId: "req-entry",
  });

  it("does not present a service outage as a wrong network password", () => {
    expect(networkEntryErrorKey(error(401, "invalid_credentials"))).toBe("networkLogin.notFound");
    expect(networkEntryErrorKey(error(503, "network_registry_unavailable"))).toBe("networkLogin.unavailable");
    expect(networkEntryErrorKey(error(0, "network_error"))).toBe("networkLogin.unavailable");
  });

  it("distinguishes invalid setup links, credentials, throttling, and outages", () => {
    expect(setupInspectionErrorKey(error(410, "grant_unavailable"))).toBe("setup.invalid");
    expect(setupInspectionErrorKey(error(503, "network_registry_unavailable"))).toBe("setup.unavailable");
    expect(setupSubmissionErrorKey(error(401, "invalid_credentials"))).toBe("setup.invalidCredentials");
    expect(setupSubmissionErrorKey(error(429, "rate_limited"))).toBe("setup.rateLimited");
    expect(setupSubmissionErrorKey(error(502, "upstream_unavailable"))).toBe("setup.unavailable");
  });
});

describe("Admin error copy", () => {
  const error = (status: number, code: string) => new ApiError({ status, code, message: code, requestId: "req-admin" });

  it("reads a wrong Admin password as a wrong password, whichever way it is reported", () => {
    expect(describeAdminError(error(403, "reauthentication_failed")).key).toBe("admin.passwordWrong");
    expect(describeAdminError(error(401, "invalid_credentials")).key).toBe("admin.passwordWrong");
  });

  it("still reads any other 401 as an expired session", () => {
    expect(describeAdminError(error(401, "unauthorized")).key).toBe("error.sessionExpired");
  });
});
