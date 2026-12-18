import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient, mockNetworkContext, setMockNetworkAuthenticated } from "@/api/mock-client";
import { ConnectivityPanel } from "@/components/connectivity-panel";
import { ConsoleScreen } from "@/components/console-screen";
import { AppProviders } from "@/components/providers";

function renderConsole(api: MockApiClient = new MockApiClient()) {
  return render(
    <AppProviders api={{ frontend: () => api }}>
      <ConsoleScreen networkId={mockNetworkContext.networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

async function openDrawer(user: ReturnType<typeof userEvent.setup>, name: string) {
  const table = await screen.findByRole("table");
  await user.click(within(table).getByRole("button", { name }));
  return screen.findByRole("dialog", { name });
}

function field(drawer: HTMLElement, label: string) {
  const term = within(drawer).getByText(label, { selector: "dt" });
  return term.nextElementSibling as HTMLElement;
}

beforeEach(() => setMockNetworkAuthenticated(true));
afterEach(() => setMockNetworkAuthenticated(false));

/** Writes open once the session and a fresh snapshot are both in. */
async function waitForWrites(drawer: HTMLElement) {
  await waitFor(() => expect(within(drawer).getByLabelText("成员名称")).toBeEnabled());
}

describe("member detail drawer", () => {
  it("opens from the member list with the member's identity and connection", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Office NAS");

    expect(field(drawer, "Node ID")).toHaveTextContent("c1d2e3f4a5");
    expect(field(drawer, "托管 IP")).toHaveTextContent("192.0.2.31");
    expect(field(drawer, "授权状态")).toHaveTextContent("已授权");
    expect(field(drawer, "加入时间")).not.toHaveTextContent("—");
    expect(field(drawer, "状态")).toHaveTextContent("在线");
    expect(field(drawer, "上线于")).toHaveTextContent("昨天");
    expect(field(drawer, "最近活动")).toHaveTextContent("1分钟前");
    expect(field(drawer, "延迟")).toHaveTextContent("23 ms");
    expect(field(drawer, "链路")).toHaveTextContent("直连");
    expect(field(drawer, "客户端版本")).toHaveTextContent("1.14.2");
  });

  it("keeps diagnostics, Physical IP included, collapsed until asked for", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Studio Mac");
    const summary = within(drawer).getByText("诊断信息");
    const diagnostics = summary.closest("details")!;
    expect(diagnostics).not.toHaveAttribute("open");

    await user.click(summary);
    expect(diagnostics).toHaveAttribute("open");
    expect(within(diagnostics).getByText("物理 IP")).toBeVisible();
    expect(within(diagnostics).getByText("198.51.100.24")).toBeVisible();
    expect(within(diagnostics).queryByText("操作系统")).not.toBeInTheDocument();
  });

  it("lists the member's own recent audit events", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    await api.update("c1d2e3f4a5", { name: "Office NAS" + " 2" });
    await api.update("c1d2e3f4a5", { name: "Office NAS" });
    const query = vi.spyOn(api, "auditEvents");
    renderConsole(api);

    const drawer = await openDrawer(user, "Office NAS");
    const list = await within(drawer).findByRole("list", { name: "最近变更" });

    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).toHaveTextContent("已修改");
    expect(list).not.toHaveTextContent("已批准");
    // Both changes were made from this owner session.
    expect(within(list).getAllByRole("listitem").map((row) => row.querySelector(".audit-actor")?.textContent))
      .toEqual(["操作者：owner", "操作者：owner"]);
    expect(query).toHaveBeenCalledWith({ nodeId: "c1d2e3f4a5", limit: 20 });
  });

  it("says when the member's changes cannot be read instead of claiming there are none", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const query = vi.spyOn(api, "auditEvents").mockResolvedValueOnce({ events: [], nextCursor: null, memberAudit: "unavailable" });
    renderConsole(api);

    const drawer = await openDrawer(user, "Studio Mac");

    expect(await within(drawer).findByRole("alert")).toHaveTextContent("无法加载审计事件");
    expect(within(drawer).queryByText("该成员还没有变更记录。")).not.toBeInTheDocument();
    query.mockRestore();
    await user.click(within(drawer).getByRole("button", { name: "重试" }));
    const rows = within(await within(drawer).findByRole("list", { name: "最近变更" })).getAllByRole("listitem");
    // The approval was recorded before audit events named their actor.
    expect(rows.map((row) => row.querySelector(".audit-actor")?.textContent)).toEqual(["操作者：owner", "操作者：—"]);
  });

  it("drops audit and telemetry parts without an error when the backend lacks them", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient("legacy-backend");
    const capabilities = vi.spyOn(api, "capabilities");
    const query = vi.spyOn(api, "auditEvents");
    renderConsole(api);
    await waitFor(() => expect(capabilities).toHaveBeenCalled());

    const drawer = await openDrawer(user, "Office NAS");

    expect(within(drawer).getByText("客户端版本", { selector: "dt" })).toBeInTheDocument();
    expect(within(drawer).queryByText("最近变更")).not.toBeInTheDocument();
    expect(within(drawer).queryByText("上线于", { selector: "dt" })).not.toBeInTheDocument();
    expect(within(drawer).queryByText("链路", { selector: "dt" })).not.toBeInTheDocument();
    expect(within(drawer).queryByRole("alert")).not.toBeInTheDocument();
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps the Protected member's destructive actions unavailable", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Gateway");
    await waitForWrites(drawer);

    expect(within(drawer).getByRole("button", { name: "取消授权" })).toBeDisabled();
    expect(within(drawer).getByRole("button", { name: "删除成员" })).toBeDisabled();
    expect(within(drawer).queryByLabelText("固定 IP")).not.toBeInTheDocument();
  });

  it("renames a member and keeps the drawer open on the updated record", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Studio Mac");
    await waitForWrites(drawer);
    const before = await within(drawer).findByRole("list", { name: "最近变更" });
    expect(within(before).getAllByRole("listitem")).toHaveLength(2);

    await user.clear(within(drawer).getByLabelText("成员名称"));
    await user.type(within(drawer).getByLabelText("成员名称"), "Studio Mini");
    await user.click(within(drawer).getByRole("button", { name: "保存更改" }));

    expect(await screen.findByText("成员信息已更新。")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Studio Mini" })).toBe(drawer);
    await waitFor(() => expect(within(drawer).getAllByRole("listitem")).toHaveLength(3));
  });

  it("deauthorizes only after confirmation", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const deauthorize = vi.spyOn(api, "deauthorize");
    renderConsole(api);

    const drawer = await openDrawer(user, "Studio Mac");
    await waitForWrites(drawer);
    await user.click(within(drawer).getByRole("button", { name: "取消授权" }));
    expect(deauthorize).not.toHaveBeenCalled();
    expect(within(drawer).getByText("取消成员授权？")).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "确认操作" })).toHaveFocus();

    await user.click(within(drawer).getByRole("button", { name: "确认操作" }));

    expect(deauthorize).toHaveBeenCalledWith("b1c2d3e4f5");
    await waitFor(() => expect(field(drawer, "授权状态")).toHaveTextContent("未授权"));
    expect(within(drawer).getByRole("button", { name: "授权" })).toBeInTheDocument();
  });

  it("deletes a member after confirmation and closes the drawer", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Studio Mac");
    await waitForWrites(drawer);
    await user.click(within(drawer).getByRole("button", { name: "删除成员" }));
    await user.click(within(drawer).getByRole("button", { name: "确认操作" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("成员记录已删除。")).toBeInTheDocument();
    expect(within(screen.getByRole("table")).queryByText("Studio Mac")).not.toBeInTheDocument();
  });

  it("opens from the pending queue, where it shows diagnostics and authorizes", async () => {
    const user = userEvent.setup();
    renderConsole();

    const pending = await screen.findByRole("heading", { name: "待审批" });
    const queue = pending.closest("section")!;
    await user.click(await within(queue).findByRole("button", { name: "新设备" }));
    const drawer = await screen.findByRole("dialog", { name: "新设备" });
    await waitForWrites(drawer);

    expect(field(drawer, "授权状态")).toHaveTextContent("未授权");
    expect(within(drawer).getByText("诊断信息").closest("details")).not.toHaveAttribute("open");
    await user.click(within(drawer).getByRole("button", { name: "授权" }));

    expect(await screen.findByText("当前没有待审批设备。")).toBeInTheDocument();
    await waitFor(() => expect(field(drawer, "授权状态")).toHaveTextContent("已授权"));
  });

  it("authorizes with the name and IP typed but not yet saved", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const approve = vi.spyOn(api, "approve");
    const update = vi.spyOn(api, "update");
    renderConsole(api);

    const pending = await screen.findByRole("heading", { name: "待审批" });
    await user.click(await within(pending.closest("section")!).findByRole("button", { name: "新设备" }));
    const drawer = await screen.findByRole("dialog", { name: "新设备" });
    await waitForWrites(drawer);

    await user.clear(within(drawer).getByLabelText("成员名称"));
    await user.type(within(drawer).getByLabelText("成员名称"), "Test Laptop");
    await user.type(within(drawer).getByLabelText("固定 IP"), "192.0.2.50");
    await user.click(within(drawer).getByRole("button", { name: "授权" }));

    expect(approve).toHaveBeenCalledWith("a1b2c3d4e5", { name: "Test Laptop", ip: "192.0.2.50" });
    expect(update).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: "Test Laptop" })).toBe(drawer);
    await waitFor(() => expect(field(drawer, "托管 IP")).toHaveTextContent("192.0.2.50"));
    expect(within(drawer).getByRole("button", { name: "保存更改" })).toBeDisabled();
  });

  it("does not authorize while a typed edit is invalid", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const approve = vi.spyOn(api, "approve");
    renderConsole(api);

    const pending = await screen.findByRole("heading", { name: "待审批" });
    await user.click(await within(pending.closest("section")!).findByRole("button", { name: "新设备" }));
    const drawer = await screen.findByRole("dialog", { name: "新设备" });
    await waitForWrites(drawer);

    await user.type(within(drawer).getByLabelText("固定 IP"), "not-an-ip");
    await user.click(within(drawer).getByRole("button", { name: "授权" }));

    expect(approve).not.toHaveBeenCalled();
    expect(within(drawer).getByLabelText("固定 IP")).toHaveAttribute("aria-invalid", "true");
  });

  it("still closes on Escape after a save leaves focus outside the drawer", async () => {
    const user = userEvent.setup();
    renderConsole();

    const drawer = await openDrawer(user, "Studio Mac");
    await waitForWrites(drawer);
    await user.clear(within(drawer).getByLabelText("成员名称"));
    await user.type(within(drawer).getByLabelText("成员名称"), "Studio Mini");
    await user.click(within(drawer).getByRole("button", { name: "保存更改" }));
    expect(await screen.findByText("成员信息已更新。")).toBeInTheDocument();

    // Browsers drop focus to <body> when the focused Save button turns disabled,
    // so the key event starts there rather than inside the drawer.
    fireEvent.keyDown(document.body, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("no longer offers device information in the approve dialog", async () => {
    const user = userEvent.setup();
    renderConsole();

    const pending = await screen.findByRole("heading", { name: "待审批" });
    await user.click(within(pending.closest("section")!).getByRole("button", { name: "批准" }));
    const dialog = await screen.findByRole("dialog", { name: "批准设备" });

    expect(within(dialog).queryByText("诊断信息")).not.toBeInTheDocument();
    expect(dialog.querySelector("details")).toBeNull();
  });

  it("opens when clicking a desktop table row cell and exposes search id and clear filters", async () => {
    const user = userEvent.setup();
    renderConsole();

    const table = await screen.findByRole("table");
    const ipCell = within(table).getByText("192.0.2.31");
    await user.click(ipCell);
    const drawer = await screen.findByRole("dialog", { name: "Office NAS" });
    expect(drawer.querySelector(".modal-header")).toBeInTheDocument();
    expect(drawer.querySelector(".modal-body")).toBeInTheDocument();
    expect(drawer.querySelector(".modal-header")?.contains(drawer.querySelector(".modal-body"))).toBe(false);

    await user.click(within(drawer).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const searchInput = document.getElementById("member-search-input") as HTMLInputElement;
    expect(searchInput).toBeInTheDocument();
    await user.type(searchInput, "no-such-device-xyz");
    expect(await screen.findByText("没有符合当前搜索和筛选条件的成员。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(searchInput).toHaveValue("");
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  it("promotes Authorize to primary on pending members and explains deauthorize vs delete on authorized members", async () => {
    const user = userEvent.setup();
    renderConsole();

    const pending = await screen.findByRole("heading", { name: "待审批" });
    await user.click(await within(pending.closest("section")!).findByRole("button", { name: "新设备" }));
    const pendingDrawer = await screen.findByRole("dialog", { name: "新设备" });
    await waitForWrites(pendingDrawer);

    expect(within(pendingDrawer).getByRole("button", { name: "授权" })).toHaveClass("button-primary");
    expect(within(pendingDrawer).getByRole("button", { name: "保存更改" })).toHaveClass("button-secondary");
    expect(within(pendingDrawer).queryByText("取消授权会撤回网络访问但保留记录；删除成员会移除记录。")).not.toBeInTheDocument();

    await user.click(within(pendingDrawer).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const authDrawer = await openDrawer(user, "Studio Mac");
    await waitForWrites(authDrawer);
    expect(within(authDrawer).getByRole("button", { name: "保存更改" })).toHaveClass("button-primary");
    expect(within(authDrawer).getByText("取消授权会撤回网络访问但保留记录；删除成员会移除记录。")).toBeInTheDocument();
  });

  it("renders clickable member links, offline-only badge, and path explanation in ConnectivityPanel", async () => {
    const user = userEvent.setup();
    const onOpenMember = vi.fn();
    render(
      <AppProviders>
        <ConnectivityPanel api={new MockApiClient()} refreshKey={0} onOpenMember={onOpenMember} />
      </AppProviders>,
    );

    const links = await screen.findByRole("region", { name: "成员链路" });
    expect(within(links).getByText(/直连表示成员与控制器点对点通信/)).toBeInTheDocument();

    const rows = within(links).getAllByRole("listitem");
    const offline = rows.find((row) => row.textContent?.includes("Studio Mac"))!;
    expect(offline).toHaveTextContent("离线");
    expect(offline).not.toHaveTextContent("直连");
    expect(offline).not.toHaveTextContent("经 Root 中继");

    await user.click(within(links).getByRole("button", { name: "Office NAS" }));
    expect(onOpenMember).toHaveBeenCalledWith("c1d2e3f4a5");
  });
});
