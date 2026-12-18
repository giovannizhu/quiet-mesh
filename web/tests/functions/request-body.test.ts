import { parseJsonObject } from "@server/pages/request-body";

function jsonRequest(body: string): Request {
  return new Request("https://console.test/api/admin/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe("bounded JSON request bodies", () => {
  it("accepts a small object and rejects unsupported media", async () => {
    await expect(parseJsonObject(jsonRequest('{"password":"ok"}'))).resolves.toEqual({ password: "ok" });
    const response = await parseJsonObject(new Request("https://console.test/api/setup/inspect", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    }));
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(415);
  });

  it("stops reading a streaming body once it exceeds the limit", async () => {
    const request = jsonRequest(JSON.stringify({ value: "x".repeat(9_000) }));
    const response = await parseJsonObject(request);
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(413);
    await expect((response as Response).json()).resolves.toMatchObject({
      error: { code: "body_too_large" },
    });
  });
});
