import { ApiError } from "@/domain";
import { decodeAuditPage, decodeNotificationChannel, decodeNotificationChannels, HttpApiClient } from "@/api";
import { MockApiClient } from "@/api/mock-client";

const networkId = "deadbeef00c0ffee";
const channelId = "0123456789abcdef";

const rawChannel = {
  id: channelId,
  type: "webhook",
  name: "Ops chat",
  enabled: true,
  locale: "zh",
  createdMs: 1_700_000_000_000,
  updatedMs: 1_700_000_100_000,
  lastResult: { atMs: 1_700_000_200_000, ok: false, reason: "http_status_500" },
  webhook: { urlSummary: "https://hooks.example.com/…", hmacKeySet: true },
};

const rawTelegram = {
  id: "fedcba9876543210",
  type: "telegram",
  name: "Phone",
  enabled: true,
  locale: "en",
  createdMs: 1_700_000_000_000,
  updatedMs: 1_700_000_000_000,
  lastResult: { atMs: 1_700_000_200_000, ok: false, reason: "telegram_chat_not_found" },
  telegram: { chatId: "-1001234567890", botTokenSet: true },
};
const BOT_TOKEN = "123456789:EXAMPLE-token_for-tests-0123456789ab";

describe("notification channel API contract", () => {
  it("decodes a channel list and a single channel", () => {
    expect(decodeNotificationChannels({ channels: [rawChannel], requestId: "r" })).toEqual([rawChannel]);
    expect(decodeNotificationChannel({ channel: { ...rawChannel, lastResult: null }, requestId: "r" }))
      .toEqual({ ...rawChannel, lastResult: null });
  });

  it("never keeps a secret a backend wrongly returns", () => {
    const decoded = decodeNotificationChannel({
      channel: {
        ...rawChannel,
        secrets: { url: "https://hooks.example.com/hook/example-secret-path" },
        webhook: { ...rawChannel.webhook, url: "https://hooks.example.com/hook/example-secret-path", hmacKey: "example-signing-key" },
      },
    });
    expect(decoded).toEqual(rawChannel);
    expect(JSON.stringify(decoded)).not.toContain("example-secret-path");
  });

  it("decodes a Telegram channel and drops a bot token a backend wrongly returns", () => {
    expect(decodeNotificationChannels({ channels: [rawChannel, rawTelegram] })).toEqual([rawChannel, rawTelegram]);
    const decoded = decodeNotificationChannel({
      channel: { ...rawTelegram, botToken: BOT_TOKEN, telegram: { ...rawTelegram.telegram, botToken: BOT_TOKEN } },
    });
    expect(decoded).toEqual(rawTelegram);
    expect(JSON.stringify(decoded)).not.toContain("EXAMPLE-token");
  });

  it.each([
    [{ ...rawChannel, id: "short" }, /id/],
    [{ ...rawChannel, type: "carrier-pigeon" }, /type/],
    [{ ...rawTelegram, telegram: null }, /telegram/],
    [{ ...rawTelegram, telegram: { chatId: 12345, botTokenSet: true } }, /telegram/],
    [{ ...rawChannel, type: "telegram" }, /telegram/],
    [{ ...rawChannel, locale: "fr" }, /locale/],
    [{ ...rawChannel, enabled: "yes" }, /enabled/],
    [{ ...rawChannel, webhook: null }, /webhook/],
    [{ ...rawChannel, lastResult: { ok: true } }, /lastResult/],
  ])("rejects a malformed channel %#", (channel, field) => {
    expect(() => decodeNotificationChannel({ channel })).toThrowError(ApiError);
    expect(() => decodeNotificationChannel({ channel })).toThrowError(field);
  });

  it("decodes channel Audit events, which may have no Node ID", () => {
    const page = decodeAuditPage({
      events: [
        { id: "m:3", source: "channel", timestampMs: 3, type: "channel.delivery_failed", nodeId: "a1b2c3d4e5", channelId, reason: "timeout", changedFields: [], requestId: null, actor: "system", url: "https://hooks.example.com/secret" },
        { id: "m:2", source: "channel", timestampMs: 2, type: "channel.updated", nodeId: null, channelId, reason: null, changedFields: ["hmacKey", "url"], requestId: "req-2", actor: "owner" },
      ],
      nextCursor: null,
      memberAudit: "available",
    });
    expect(page.events).toEqual([
      { id: "m:3", source: "channel", timestampMs: 3, type: "channel.delivery_failed", nodeId: "a1b2c3d4e5", channelId, reason: "timeout", changedFields: [], requestId: null, actor: "system" },
      { id: "m:2", source: "channel", timestampMs: 2, type: "channel.updated", nodeId: null, channelId, reason: null, changedFields: ["hmacKey", "url"], requestId: "req-2", actor: "owner" },
    ]);
    expect(() => decodeAuditPage({
      events: [{ id: "m:1", source: "member", timestampMs: 1, type: "member.approved", nodeId: null, changedFields: [], requestId: null }],
      nextCursor: null,
      memberAudit: "available",
    })).toThrowError(/nodeId/);
    expect(() => decodeAuditPage({
      events: [{ id: "m:1", source: "channel", timestampMs: 1, type: "member.approved", nodeId: null, channelId, reason: null, changedFields: [], requestId: null }],
      nextCursor: null,
      memberAudit: "available",
    })).toThrowError(/type/);
  });

  it("calls the network-scoped channel routes with only the given fields", async () => {
    const request = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith("/test")) return Response.json({ result: { ok: false, reason: "redirect_rejected" } });
      if (init?.method === "DELETE") return Response.json({ deleted: true, channelId });
      if (init?.method === undefined) return Response.json({ channels: [rawChannel] });
      return Response.json({ channel: rawChannel });
    });
    const client = new HttpApiClient(networkId, request);
    const base = `/api/network/${networkId}/notifications`;

    await expect(client.notificationChannels()).resolves.toEqual([rawChannel]);
    await expect(client.createNotificationChannel({
      type: "webhook",
      name: "Ops chat",
      enabled: true,
      locale: "zh",
      webhook: { url: "https://hooks.example.com/hook/example-secret-path" },
    })).resolves.toEqual(rawChannel);
    await client.updateNotificationChannel(channelId, { webhook: { hmacKey: null } });
    await expect(client.testNotificationChannel(channelId)).resolves.toEqual({ ok: false, reason: "redirect_rejected" });
    await client.deleteNotificationChannel(channelId);

    const calls = request.mock.calls.map(([path, init]) => [path, init?.method ?? "GET", init?.body ?? null]);
    expect(calls).toEqual([
      [base, "GET", null],
      [base, "POST", JSON.stringify({ type: "webhook", name: "Ops chat", enabled: true, locale: "zh", webhook: { url: "https://hooks.example.com/hook/example-secret-path" } })],
      [`${base}/${channelId}`, "PATCH", JSON.stringify({ webhook: { hmacKey: null } })],
      [`${base}/${channelId}/test`, "POST", null],
      [`${base}/${channelId}`, "DELETE", null],
    ]);
    expect(() => client.deleteNotificationChannel("../members")).toThrowError(ApiError);
  });

  it("creates and updates a Telegram channel with only its own fields", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ channel: rawTelegram }));
    const client = new HttpApiClient(networkId, request);
    const base = `/api/network/${networkId}/notifications`;

    await expect(client.createNotificationChannel({
      type: "telegram",
      name: "Phone",
      enabled: true,
      locale: "en",
      telegram: { botToken: BOT_TOKEN, chatId: "-1001234567890" },
    })).resolves.toEqual(rawTelegram);
    await client.updateNotificationChannel(rawTelegram.id, { telegram: { chatId: "@example_alerts" } });

    expect(request.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
      [base, "POST", JSON.stringify({ type: "telegram", name: "Phone", enabled: true, locale: "en", telegram: { botToken: BOT_TOKEN, chatId: "-1001234567890" } })],
      [`${base}/${rawTelegram.id}`, "PATCH", JSON.stringify({ telegram: { chatId: "@example_alerts" } })],
    ]);
  });

  it("mock client stores channels without echoing secrets and audits changes", async () => {
    const api = new MockApiClient();
    expect(await api.capabilities()).toContain("notifications");
    const created = await api.createNotificationChannel({
      type: "webhook",
      name: "Ops chat",
      enabled: true,
      locale: "en",
      webhook: { url: "https://hooks.example.com/hook/example-secret-path", hmacKey: "example-signing-key-0123456789" },
    });
    expect(created.type === "webhook" && created.webhook).toEqual({ urlSummary: "https://hooks.example.com/…", hmacKeySet: true });
    expect(JSON.stringify(await api.notificationChannels())).not.toContain("example-secret-path");
    expect(await api.testNotificationChannel(created.id)).toEqual({ ok: true, reason: null });
    await api.deleteNotificationChannel(created.id);
    expect(await api.notificationChannels()).toEqual([]);
    const types = (await api.auditEvents()).events.map((event) => event.type);
    expect(types.slice(0, 2)).toEqual(["channel.deleted", "channel.created"]);
    expect((await new MockApiClient("legacy-backend").capabilities())).not.toContain("notifications");
  });

  it("mock client keeps a Telegram bot token write-only", async () => {
    const api = new MockApiClient();
    const created = await api.createNotificationChannel({
      type: "telegram",
      name: "Phone",
      enabled: true,
      locale: "zh",
      telegram: { botToken: BOT_TOKEN, chatId: "-1001234567890" },
    });
    expect(created).toMatchObject({ type: "telegram", telegram: { chatId: "-1001234567890", botTokenSet: true } });
    const updated = await api.updateNotificationChannel(created.id, { telegram: { botToken: BOT_TOKEN, chatId: "@example_alerts" } });
    expect(updated).toMatchObject({ telegram: { chatId: "@example_alerts", botTokenSet: true } });
    expect(JSON.stringify(await api.notificationChannels())).not.toContain("EXAMPLE-token");
    const events = (await api.auditEvents()).events;
    expect(events[0]).toMatchObject({ type: "channel.updated", changedFields: ["botToken", "chatId"] });
  });
});
