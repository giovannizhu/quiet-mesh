import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { AuditPanel } from "@/components/audit-panel";
import { ConsoleScreen } from "@/components/console-screen";
import { AppProviders } from "@/components/providers";
import { localeStorageKey } from "@/i18n/config";

const networkId = mockNetworkContext.networkId;

function renderConsole(api: MockApiClient) {
  return render(
    <AppProviders api={{ frontend: () => api }}>
      <ConsoleScreen networkId={networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

function auditRows() {
  return within(screen.getByRole("list", { name: "审计事件" })).getAllByRole("listitem");
}

describe("network audit page", () => {
  it("opens from the console with member and Registry events merged", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "审计" }));

    expect(await screen.findByRole("heading", { name: "网络审计" })).toBeInTheDocument();
    await waitFor(() => expect(auditRows()).toHaveLength(4));
    expect(auditRows().map((row) => row.querySelector(".audit-type")?.textContent)).toEqual([
      "已修改", "已修改网络密码", "已批准", "已使用认领链接",
    ]);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "成员" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "成员" }));
    expect(await screen.findByRole("heading", { name: "成员" })).toBeVisible();
  });

  it("gives each view one page heading and keeps member actions on the members view", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    expect(await screen.findByRole("heading", { level: 1, name: "成员控制台" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加设备" })).toBeInTheDocument();

    for (const [tab, heading] of [["审计", "网络审计"], ["网络配置", "网络配置"], ["连接", "连接"], ["通知", "通知渠道"]] as const) {
      await user.click(screen.getByRole("tab", { name: tab }));
      expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "添加设备" })).not.toBeInTheDocument();
      // Only Connectivity follows the snapshot refresh, so only it keeps the switch.
      if (tab === "连接") expect(screen.getByRole("switch", { name: /自动刷新/ })).toBeInTheDocument();
      else expect(screen.queryByRole("switch", { name: /自动刷新/ })).not.toBeInTheDocument();
    }

    await user.click(screen.getByRole("tab", { name: "成员" }));
    expect(await screen.findByRole("heading", { level: 1, name: "成员控制台" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加设备" })).toBeInTheDocument();
  });

  it("keeps Registry events with a notice when the backend does not record member changes", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient("legacy-backend"));

    await user.click(await screen.findByRole("tab", { name: "审计" }));

    await waitFor(() => expect(auditRows()).toHaveLength(2));
    expect(auditRows()[0]).toHaveTextContent("已修改网络密码");
    expect(screen.getByRole("status")).toHaveTextContent("此网络的后端不记录成员变更");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps Registry events with a notice when the backend is unreachable", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "auditEvents").mockResolvedValue({
      events: [{ id: "r:abc", source: "registry", timestampMs: Date.now() - 1_000, type: "grant.reset.consumed", actor: "owner" }],
      nextCursor: null,
      memberAudit: "unavailable",
    });
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    await waitFor(() => expect(auditRows()).toHaveLength(1));
    expect(auditRows()[0]).toHaveTextContent("已使用重置链接");
    expect(screen.getByRole("status")).toHaveTextContent("暂时无法读取成员变更");
  });

  it("filters events by type and time range", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    await api.deauthorize("b1c2d3e4f5");
    const query = vi.spyOn(api, "auditEvents");
    render(<AppProviders><AuditPanel api={api} memberNames={new Map([["b1c2d3e4f5", "Studio Mac"]])} /></AppProviders>);

    await waitFor(() => expect(auditRows()).toHaveLength(5));
    expect(auditRows()[0]).toHaveTextContent("已取消授权");
    expect(auditRows()[0]).toHaveTextContent("Studio Mac");
    expect(auditRows()[0]).toHaveTextContent("b1c2d3e4f5");

    await user.selectOptions(screen.getByRole("combobox", { name: "事件类型" }), "member.updated");
    await waitFor(() => expect(auditRows()).toHaveLength(1));
    expect(auditRows()[0]).toHaveTextContent("已修改");
    expect(auditRows()[0]).toHaveTextContent("名称");
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ types: ["member.updated"] }));

    await user.selectOptions(screen.getByRole("combobox", { name: "事件类型" }), "network.password_changed");
    await waitFor(() => expect(auditRows()).toHaveLength(1));
    expect(auditRows()[0]).toHaveTextContent("已修改网络密码");
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ types: ["network.password_changed"] }));

    await user.selectOptions(screen.getByRole("combobox", { name: "事件类型" }), "member.approved");
    await waitFor(() => expect(auditRows()[0]).toHaveTextContent("已批准"));
    await user.selectOptions(screen.getByRole("combobox", { name: "时间范围" }), "1d");
    expect(await screen.findByText("没有符合筛选条件的事件。")).toBeInTheDocument();
    const lastQuery = query.mock.lastCall![0]!;
    expect(lastQuery.sinceMs).toBeGreaterThan(Date.now() - 86_400_000 - 5_000);

    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(auditRows()).toHaveLength(5));
  });

  it("loads further pages with the cursor", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    for (let index = 0; index < 50; index += 1) {
      await api.update("b1c2d3e4f5", { name: `Name ${index}` });
    }
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    await waitFor(() => expect(auditRows()).toHaveLength(50));
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(auditRows()).toHaveLength(54));
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();
  });

  it("reports a load failure with a retry", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    api.failNext(500);
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载审计事件");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(auditRows()).toHaveLength(4));
  });

  it("shows who made each change, and a dash for an event recorded before actors were", async () => {
    const api = new MockApiClient();
    const now = Date.now();
    vi.spyOn(api, "auditEvents").mockResolvedValue({
      events: [
        { id: "m:4", source: "member", timestampMs: now - 1_000, type: "member.updated", nodeId: "b1c2d3e4f5", changedFields: ["name"], requestId: null, actor: "owner" },
        { id: "m:3", source: "channel", timestampMs: now - 2_000, type: "channel.deleted", channelId: "c1", nodeId: null, changedFields: [], reason: null, requestId: null, actor: "admin" },
        { id: "m:2", source: "channel", timestampMs: now - 3_000, type: "channel.delivery_failed", channelId: "c1", nodeId: "b1c2d3e4f5", changedFields: [], reason: "timeout", requestId: null, actor: "system" },
        { id: "r:abc", source: "registry", timestampMs: now - 4_000, type: "grant.claim.consumed", actor: "owner" },
        { id: "m:1", source: "member", timestampMs: now - 5_000, type: "member.approved", nodeId: "b1c2d3e4f5", changedFields: [], requestId: null, actor: null },
      ],
      nextCursor: null,
      memberAudit: "available",
    });
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    await waitFor(() => expect(auditRows()).toHaveLength(5));
    expect(auditRows().map((row) => row.querySelector(".audit-actor")?.textContent)).toEqual([
      "操作者：owner", "操作者：管理员", "操作者：系统", "操作者：owner", "操作者：—",
    ]);
  });

  it("names the actor in English", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    const api = new MockApiClient();
    vi.spyOn(api, "auditEvents").mockResolvedValue({
      events: ["owner", "admin", "system", null].map((actor, index) => ({
        id: `m:${index + 1}`, source: "member" as const, timestampMs: Date.now() - index, type: "member.updated" as const,
        nodeId: "b1c2d3e4f5", changedFields: [], requestId: null, actor: actor as "owner" | "admin" | "system" | null,
      })),
      nextCursor: null,
      memberAudit: "available",
    });
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    const list = await screen.findByRole("list", { name: "Audit events" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(4));
    expect(within(list).getAllByRole("listitem").map((row) => row.querySelector(".audit-actor")?.textContent)).toEqual([
      "By: Owner", "By: Admin", "By: System", "By: —",
    ]);
  });

  it("lists a Network config change by its changed fields, with no Member", async () => {
    const api = new MockApiClient();
    const { revision } = await api.networkConfig();
    await api.updateNetworkConfig(revision, { mtu: 1400, name: "renamed" });
    render(<AppProviders><AuditPanel api={api} memberNames={new Map()} /></AppProviders>);

    await waitFor(() => expect(auditRows()[0]).toHaveTextContent("网络配置已修改"));
    const row = auditRows()[0];
    expect(row).toHaveTextContent("网络配置已修改");
    expect(row).toHaveTextContent("变更：MTU、名称");
    expect(row).toHaveTextContent("整个网络");
  });

  it("groups event types into optgroups, labels registry rows as whole network, and opens known members", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const onOpenMember = vi.fn();
    render(
      <AppProviders>
        <AuditPanel api={api} memberNames={new Map([["b1c2d3e4f5", "Studio Mac"]])} onOpenMember={onOpenMember} />
      </AppProviders>,
    );

    await waitFor(() => expect(auditRows()).toHaveLength(4));

    const typeSelect = screen.getByRole("combobox", { name: "事件类型" });
    const groups = [...typeSelect.querySelectorAll("optgroup")];
    expect(groups.map((group) => group.label)).toEqual(["成员", "注册表", "配置与通知"]);
    expect(typeSelect.querySelectorAll("optgroup option")).toHaveLength(14);

    // Registry rows carry "整个网络" in the middle column rather than a blank cell.
    const passwordRow = auditRows().find((row) => row.textContent?.includes("已修改网络密码"))!;
    expect(passwordRow).toHaveTextContent("整个网络");

    await user.click(within(auditRows()[0]).getByRole("button", { name: "Studio Mac" }));
    expect(onOpenMember).toHaveBeenCalledWith("b1c2d3e4f5");
  });
});
