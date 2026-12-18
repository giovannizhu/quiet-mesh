import { channelDraft, readChannelDraft, type ChannelDraft, type NotificationChannel } from "@/domain";

const BOT_TOKEN = "123456789:EXAMPLE-token_for-tests-0123456789ab";
const base = { id: "0123456789abcdef", name: "Ops", enabled: true, locale: "zh" as const, createdMs: 1, updatedMs: 1, lastResult: null };
const webhook: NotificationChannel = { ...base, type: "webhook", webhook: { urlSummary: "https://hooks.example.com/…", hmacKeySet: true } };
const telegram: NotificationChannel = { ...base, type: "telegram", telegram: { chatId: "-1001234567890", botTokenSet: true } };

const addWebhook = { mode: "add", type: "webhook" } as const;
const addTelegram = { mode: "add", type: "telegram" } as const;
const draft = (overrides: Partial<ChannelDraft>): ChannelDraft => ({ ...channelDraft(addWebhook, "zh"), ...overrides });

describe("channel draft", () => {
  it("starts a new channel empty and enabled, in the interface's language", () => {
    expect(channelDraft(addTelegram, "en")).toEqual({
      name: "", locale: "en", enabled: true, url: "", hmacKey: "", removeKey: false, botToken: "", chatId: "",
    });
  });

  it("starts an edit from the channel, with every secret empty", () => {
    expect(channelDraft({ mode: "edit", channel: { ...telegram, enabled: false } }, "en"))
      .toMatchObject({ name: "Ops", locale: "zh", enabled: false, botToken: "", chatId: "-1001234567890" });
    expect(channelDraft({ mode: "edit", channel: webhook }, "en")).toMatchObject({ url: "", hmacKey: "", removeKey: false });
  });

  it("creates a webhook from trimmed values, with the signing key only when one was typed", () => {
    expect(readChannelDraft(addWebhook, draft({ name: " Ops ", url: " https://hooks.example.com/x " }))).toEqual({
      ok: true,
      request: { kind: "create", input: { type: "webhook", name: "Ops", enabled: true, locale: "zh", webhook: { url: "https://hooks.example.com/x" } } },
    });
    const signed = readChannelDraft(addWebhook, draft({ name: "Ops", url: "https://hooks.example.com/x", hmacKey: "example-signing-key-0123" }));
    expect(signed).toMatchObject({ request: { input: { webhook: { hmacKey: "example-signing-key-0123" } } } });
  });

  it("requires a name and, for a new webhook, its URL", () => {
    expect(readChannelDraft(addWebhook, draft({ name: "  " }))).toEqual({ ok: false, errors: { name: "required", url: "required" } });
  });

  it("refuses a signing key the backend would not accept", () => {
    expect(readChannelDraft(addWebhook, draft({ name: "Ops", url: "https://hooks.example.com/x", hmacKey: "short" })))
      .toEqual({ ok: false, errors: { key: "invalid" } });
  });

  it("checks Telegram fields against the shapes the backend accepts", () => {
    expect(readChannelDraft(addTelegram, draft({ name: "Phone" }))).toEqual({ ok: false, errors: { botToken: "required", chatId: "required" } });
    expect(readChannelDraft(addTelegram, draft({ name: "Phone", botToken: "not-a-token", chatId: "chat one" })))
      .toEqual({ ok: false, errors: { botToken: "invalid", chatId: "invalid" } });
    for (const chatId of ["-1001234567890", "42", "@example_alerts"]) {
      expect(readChannelDraft(addTelegram, draft({ name: "Phone", botToken: BOT_TOKEN, chatId })).ok).toBe(true);
    }
    expect(readChannelDraft(addTelegram, draft({ name: "Phone", botToken: ` ${BOT_TOKEN} `, chatId: " 42 " }))).toEqual({
      ok: true,
      request: { kind: "create", input: { type: "telegram", name: "Phone", enabled: true, locale: "zh", telegram: { botToken: BOT_TOKEN, chatId: "42" } } },
    });
  });

  it("updates a webhook without resending its secrets, or removes its key", () => {
    const target = { mode: "edit", channel: webhook } as const;
    expect(readChannelDraft(target, { ...channelDraft(target, "zh"), enabled: false })).toEqual({
      ok: true, request: { kind: "update", id: webhook.id, patch: { name: "Ops", enabled: false, locale: "zh" } },
    });
    expect(readChannelDraft(target, { ...channelDraft(target, "zh"), removeKey: true, url: "https://hooks.example.com/y" })).toMatchObject({
      request: { patch: { webhook: { url: "https://hooks.example.com/y", hmacKey: null } } },
    });
  });

  it("keeps a Telegram bot token when editing, and sends only a changed chat", () => {
    const target = { mode: "edit", channel: telegram } as const;
    expect(readChannelDraft(target, channelDraft(target, "zh"))).toEqual({
      ok: true, request: { kind: "update", id: telegram.id, patch: { name: "Ops", enabled: true, locale: "zh" } },
    });
    expect(readChannelDraft(target, { ...channelDraft(target, "zh"), chatId: "@example_alerts" })).toMatchObject({
      request: { patch: { telegram: { chatId: "@example_alerts" } } },
    });
    expect(readChannelDraft(target, { ...channelDraft(target, "zh"), chatId: "" })).toEqual({ ok: false, errors: { chatId: "required" } });
  });
});
