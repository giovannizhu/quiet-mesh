import { onRequest as adminShell } from "../../functions/admin/[[path]]";
import { onRequest as legacyLogin } from "../../functions/login/[[path]]";
import { onRequest as setupShell } from "../../functions/setup/[[path]]";
import type { PagesEnv } from "@server/pages/types";

function envWithAssets(fetch: ReturnType<typeof vi.fn>): PagesEnv {
  return {
    SESSION_SECRET: "test-session-secret",
    ASSETS: { fetch } as unknown as Fetcher,
  };
}

describe("dynamic Pages shells", () => {
  it("serves the dedicated administrator login asset", async () => {
    const fetch = vi.fn(async (input: Request | URL | string) => {
      const url = input instanceof Request ? input.url : String(input);
      return new Response(new URL(url).pathname);
    });
    const env = envWithAssets(fetch);

    const login = await adminShell({
      request: new Request("https://console.test/admin/login/"),
      env,
    } as never);
    const registry = await adminShell({
      request: new Request("https://console.test/admin/"),
      env,
    } as never);
    const setup = await adminShell({
      request: new Request("https://console.test/admin/setup/"),
      env,
    } as never);

    expect(await login.text()).toBe("/admin/login/index.html");
    expect(await registry.text()).toBe("/admin/index.html");
    expect(await setup.text()).toBe("/admin/setup/index.html");
  });

  it("serves the administrator audit page asset", async () => {
    const fetch = vi.fn(async (input: Request | URL | string) => {
      const url = input instanceof Request ? input.url : String(input);
      return new Response(new URL(url).pathname);
    });
    const audit = await adminShell({
      request: new Request("https://console.test/admin/audit/"),
      env: envWithAssets(fetch),
    } as never);
    expect(await audit.text()).toBe("/admin/audit/index.html");
  });

  it("fails closed for unknown admin and setup paths", async () => {
    const fetch = vi.fn(async () => new Response("asset"));
    const env = envWithAssets(fetch);

    const unknownAdmin = await adminShell({
      request: new Request("https://console.test/admin/unknown"),
      env,
    } as never);
    const unknownSetup = await setupShell({
      request: new Request("https://console.test/setup/unknown"),
      env,
    } as never);

    expect(unknownAdmin.status).toBe(404);
    expect(unknownSetup.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("permanently redirects the removed legacy login route", async () => {
    const response = await legacyLogin({
      request: new Request("https://console.test/login"),
    } as never);

    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/admin/login/");
  });
});
