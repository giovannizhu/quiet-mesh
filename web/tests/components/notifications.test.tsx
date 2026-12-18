import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { AuditPanel } from "@/components/audit-panel";
import { ConsoleScreen } from "@/components/console-screen";
import { NotificationsPanel } from "@/components/notifications-panel";
import { AppProviders } from "@/components/providers";
import { ApiError } from "@/domain";
import { localeStorageKey } from "@/i18n/config";

const networkId = mockNetworkContext.networkId;
const SECRET_URL = "https://hooks.example.com/hook/example-secret-path";
const SECRET_KEY = "example-signing-key-0123456789";
const BOT_TOKEN = "123456789:EXAMPLE-token_for-tests-0123456789ab";
const CHAT_ID = "-1001234567890";

function renderConsole(api: MockApiClient) {
  return render(
    <AppProviders api={{ frontend: () => api }}>
      <ConsoleScreen networkId={networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

function renderPanel(api: MockApiClient) {
  return render(<AppProviders><NotificationsPanel api={api} /></AppProviders>);
}

async function addChannel(user: ReturnType<typeof userEvent.setup>, fields: { name: string; url: string; key?: string }) {
  await user.click(await screen.findByRole("button", { name: "添加 Webhook" }));
  const form = screen.getByRole("form", { name: "添加 Webhook" });
  await user.type(within(form).getByLabelText("名称"), fields.name);
  await user.type(within(form).getByLabelText("Webhook 地址"), fields.url);
  if (fields.key) await user.type(within(form).getByLabelText("签名密钥（可选）"), fields.key);
  await user.click(within(form).getByRole("button", { name: "保存" }));
}

function channelRows() {
  return within(screen.getByRole("list", { name: "通知渠道列表" })).getAllByRole("listitem");
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("notification channels", () => {
  it("opens from the console when the backend declares notifications", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "通知" }));

    expect(await screen.findByRole("heading", { name: "通知渠道" })).toBeInTheDocument();
    expect(await screen.findByText("还没有通知渠道。")).toBeInTheDocument();
  });

  it("hides the entry when the backend does not declare notifications", async () => {
    renderConsole(new MockApiClient("legacy-backend"));

    expect(await screen.findByRole("heading", { name: "成员" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "通知" })).not.toBeInTheDocument();
  });

  it("adds a webhook whose URL and key are never shown again", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const create = vi.spyOn(api, "createNotificationChannel");
    renderPanel(api);

    await addChannel(user, { name: "Ops chat", url: SECRET_URL, key: SECRET_KEY });

    await waitFor(() => expect(channelRows()).toHaveLength(1));
    expect(create).toHaveBeenCalledWith({
      type: "webhook",
      name: "Ops chat",
      enabled: true,
      locale: "zh",
      webhook: { url: SECRET_URL, hmacKey: SECRET_KEY },
    });
    const row = channelRows()[0]!;
    expect(row).toHaveTextContent("Ops chat");
    expect(row).toHaveTextContent("https://hooks.example.com/…");
    expect(row).toHaveTextContent("已启用");
    expect(row).toHaveTextContent("已签名");
    expect(row).toHaveTextContent("中文");
    expect(document.body.textContent).not.toContain("example-secret-path");
    expect(document.body.textContent).not.toContain(SECRET_KEY);
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  it("validates the form and shows the backend's target rejection", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    vi.spyOn(api, "createNotificationChannel").mockRejectedValueOnce(
      new ApiError({ status: 400, code: "target_not_allowed", message: "no", requestId: "r" }),
    );
    renderPanel(api);

    await user.click(await screen.findByRole("button", { name: "添加 Webhook" }));
    const form = screen.getByRole("form", { name: "添加 Webhook" });
    await user.click(within(form).getByRole("button", { name: "保存" }));
    expect(within(form).getByText("请输入名称。")).toBeInTheDocument();
    expect(within(form).getByText("请输入 Webhook 地址。")).toBeInTheDocument();

    await user.type(within(form).getByLabelText("名称"), "LAN hook");
    await user.type(within(form).getByLabelText("Webhook 地址"), "http://192.168.1.5/hook");
    await user.click(within(form).getByRole("button", { name: "保存" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("只允许公网 HTTPS 地址。");
  });

  it("sends a test message and reports the result in words", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    renderPanel(api);
    await addChannel(user, { name: "Ops chat", url: SECRET_URL });
    await waitFor(() => expect(channelRows()).toHaveLength(1));

    await user.click(within(channelRows()[0]!).getByRole("button", { name: "发送测试消息" }));
    expect(await screen.findByText("“Ops chat”的测试消息已发送。")).toBeInTheDocument();

    vi.spyOn(api, "testNotificationChannel").mockResolvedValueOnce({ ok: false, reason: "redirect_rejected" });
    await user.click(within(channelRows()[0]!).getByRole("button", { name: "发送测试消息" }));
    expect(await screen.findByText("“Ops chat”的测试消息发送失败：接收方要求重定向，已拒绝")).toBeInTheDocument();
  });

  it("edits a channel without resending its secrets, and deletes it after confirmation", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const update = vi.spyOn(api, "updateNotificationChannel");
    renderPanel(api);
    await addChannel(user, { name: "Ops chat", url: SECRET_URL, key: SECRET_KEY });
    await waitFor(() => expect(channelRows()).toHaveLength(1));

    await user.click(within(channelRows()[0]!).getByRole("button", { name: "编辑" }));
    const form = screen.getByRole("form", { name: "编辑“Ops chat”" });
    expect(within(form).getByLabelText("Webhook 地址")).toHaveValue("");
    await user.click(within(form).getByRole("switch", { name: "启用" }));
    await user.click(within(form).getByRole("checkbox", { name: "移除签名密钥" }));
    await user.selectOptions(within(form).getByLabelText("消息语言"), "en");
    await user.click(within(form).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(channelRows()[0]).toHaveTextContent("已停用"));
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      name: "Ops chat",
      enabled: false,
      locale: "en",
      webhook: { hmacKey: null },
    });
    expect(channelRows()[0]).toHaveTextContent("未签名");

    await user.click(within(channelRows()[0]!).getByRole("button", { name: "删除" }));
    const confirm = screen.getByRole("group", { name: "删除“Ops chat”？" });
    await user.click(within(confirm).getByRole("button", { name: "删除" }));
    expect(await screen.findByText("还没有通知渠道。")).toBeInTheDocument();
  });

  it("speaks English and defaults new channels to English messages", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    const user = userEvent.setup();
    const api = new MockApiClient();
    const create = vi.spyOn(api, "createNotificationChannel");
    renderPanel(api);

    expect(await screen.findByRole("heading", { name: "Notification channels" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add webhook" }));
    const form = screen.getByRole("form", { name: "Add webhook" });
    await user.type(within(form).getByLabelText("Name"), "Ops chat");
    await user.type(within(form).getByLabelText("Webhook URL"), SECRET_URL);
    await user.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ locale: "en" })));
  });

  it("adds a Telegram channel whose bot token is never shown again", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const create = vi.spyOn(api, "createNotificationChannel");
    renderPanel(api);

    await user.click(await screen.findByRole("button", { name: "添加 Telegram" }));
    const form = screen.getByRole("form", { name: "添加 Telegram" });
    expect(within(form).queryByLabelText("Webhook 地址")).not.toBeInTheDocument();
    await user.type(within(form).getByLabelText("名称"), "手机");
    await user.type(within(form).getByLabelText("Bot token"), BOT_TOKEN);
    await user.type(within(form).getByLabelText("Chat ID"), CHAT_ID);
    await user.click(within(form).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(channelRows()).toHaveLength(1));
    expect(create).toHaveBeenCalledWith({
      type: "telegram",
      name: "手机",
      enabled: true,
      locale: "zh",
      telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
    });
    const row = channelRows()[0]!;
    expect(row).toHaveTextContent("Telegram");
    expect(row).toHaveTextContent(`Chat ${CHAT_ID}`);
    expect(row).not.toHaveTextContent("未签名");
    expect(document.body.textContent).not.toContain("EXAMPLE-token");
  });

  it("keeps a Telegram bot token when editing", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const update = vi.spyOn(api, "updateNotificationChannel");
    renderPanel(api);

    await user.click(await screen.findByRole("button", { name: "添加 Telegram" }));
    let form = screen.getByRole("form", { name: "添加 Telegram" });
    await user.type(within(form).getByLabelText("名称"), "手机");
    await user.type(within(form).getByLabelText("Bot token"), BOT_TOKEN);
    await user.type(within(form).getByLabelText("Chat ID"), CHAT_ID);
    await user.click(within(form).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(channelRows()).toHaveLength(1));

    await user.click(within(channelRows()[0]!).getByRole("button", { name: "编辑" }));
    form = screen.getByRole("form", { name: "编辑“手机”" });
    expect(within(form).getByLabelText("Bot token")).toHaveValue("");
    expect(within(form).getByLabelText("Bot token")).toHaveAttribute("placeholder", "留空则保持当前 token");
    expect(within(form).getByLabelText("Chat ID")).toHaveValue(CHAT_ID);
    await user.clear(within(form).getByLabelText("Chat ID"));
    await user.type(within(form).getByLabelText("Chat ID"), "@example_alerts");
    await user.click(within(form).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(channelRows()[0]).toHaveTextContent("Chat @example_alerts"));
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      name: "手机",
      enabled: true,
      locale: "zh",
      telegram: { chatId: "@example_alerts" },
    });
  });

  it("explains Telegram failures in words, in both languages", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    await api.createNotificationChannel({
      type: "telegram",
      name: "Phone",
      enabled: true,
      locale: "en",
      telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
    });
    vi.spyOn(api, "testNotificationChannel").mockResolvedValueOnce({ ok: false, reason: "telegram_chat_not_found" });
    const view = renderPanel(api);
    await user.click(within((await screen.findAllByRole("listitem"))[0]!).getByRole("button", { name: "发送测试消息" }));
    expect(await screen.findByText("“Phone”的测试消息发送失败：找不到该聊天，请检查 Chat ID 并确认机器人已加入")).toBeInTheDocument();
    view.unmount();

    window.localStorage.setItem(localeStorageKey, "en");
    vi.spyOn(api, "createNotificationChannel").mockRejectedValueOnce(
      new ApiError({ status: 400, code: "invalid_telegram_chat_id", message: "no", requestId: "r" }),
    );
    vi.spyOn(api, "testNotificationChannel").mockResolvedValueOnce({ ok: false, reason: "telegram_invalid_token" });
    renderPanel(api);
    await user.click(within((await screen.findAllByRole("listitem"))[0]!).getByRole("button", { name: "Send test message" }));
    expect(await screen.findByText("Test message to “Phone” failed: the bot token is invalid or was revoked")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Telegram" }));
    const form = screen.getByRole("form", { name: "Add Telegram" });
    await user.type(within(form).getByLabelText("Name"), "Group");
    await user.type(within(form).getByLabelText("Bot token"), BOT_TOKEN);
    await user.type(within(form).getByLabelText("Chat ID"), "@example_alerts");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Telegram rejected the chat ID.");
  });

  it("reports a load failure with a retry", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    api.failNext(500);
    renderPanel(api);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载通知渠道");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("还没有通知渠道。")).toBeInTheDocument();
  });

  it("shows channel changes and failed deliveries in the audit list", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "auditEvents").mockResolvedValue({
      events: [
        { id: "m:4", source: "channel", timestampMs: Date.now(), type: "channel.delivery_failed", nodeId: "a1b2c3d4e5", channelId: "0123456789abcdef", reason: "http_status_500", changedFields: [], requestId: null, actor: "system" },
        { id: "m:3", source: "channel", timestampMs: Date.now(), type: "channel.updated", nodeId: null, channelId: "0123456789abcdef", reason: null, changedFields: ["hmacKey", "url"], requestId: null, actor: "owner" },
        { id: "m:2", source: "channel", timestampMs: Date.now(), type: "channel.updated", nodeId: null, channelId: "fedcba9876543210", reason: null, changedFields: ["botToken", "chatId"], requestId: null, actor: "owner" },
      ],
      nextCursor: null,
      memberAudit: "available",
    });
    render(<AppProviders><AuditPanel api={api} memberNames={new Map([["a1b2c3d4e5", "新设备"]])} /></AppProviders>);

    const rows = await within(await screen.findByRole("list", { name: "审计事件" })).findAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("通知发送失败");
    expect(rows[0]).toHaveTextContent("原因：接收方返回 HTTP 500");
    expect(rows[0]).toHaveTextContent("新设备");
    expect(rows[1]).toHaveTextContent("修改通知渠道");
    expect(rows[1]).toHaveTextContent("变更：签名密钥、地址");
    expect(rows[1]).toHaveTextContent("渠道 0123456789abcdef");
    expect(rows[2]).toHaveTextContent("变更：Bot token、Chat ID");
  });

  it("confirms before switching console tabs when a channel draft has unsaved edits", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "通知" }));
    await user.click(await screen.findByRole("button", { name: "添加 Webhook" }));
    const form = screen.getByRole("form", { name: "添加 Webhook" });
    await user.type(within(form).getByLabelText("名称"), "Draft channel");

    await user.click(screen.getByRole("tab", { name: "成员" }));
    const dialog = await screen.findByRole("dialog", { name: "放弃未保存的更改？" });
    await user.click(within(dialog).getByRole("button", { name: "留在此页" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "放弃未保存的更改？" })).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: "通知" })).toHaveAttribute("aria-selected", "true");
    expect(within(screen.getByRole("form", { name: "添加 Webhook" })).getByLabelText("名称")).toHaveValue("Draft channel");

    await user.click(screen.getByRole("tab", { name: "成员" }));
    const discardDialog = await screen.findByRole("dialog", { name: "放弃未保存的更改？" });
    await user.click(within(discardDialog).getByRole("button", { name: "放弃并切换" }));
    expect(screen.getByRole("tab", { name: "成员" })).toHaveAttribute("aria-selected", "true");
  });
});
