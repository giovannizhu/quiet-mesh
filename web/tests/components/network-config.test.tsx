import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { ApiError, type ApiErrorDetails } from "@/domain/types";
import { ConsoleScreen } from "@/components/console-screen";
import { NetworkConfigPanel } from "@/components/network-config-panel";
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

function renderPanel(api: MockApiClient) {
  return render(<AppProviders><NetworkConfigPanel api={api} /></AppProviders>);
}

function section(name: string) {
  return screen.getByRole("region", { name });
}

afterEach(() => {
  window.localStorage.clear();
});

describe("network config view", () => {
  it("opens from the console when the backend declares networkConfig", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "网络配置" }));

    expect(await screen.findByRole("heading", { name: "网络配置" })).toBeInTheDocument();
    expect(await screen.findByText("example-lab")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "成员" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "成员" }));
    expect(await screen.findByRole("heading", { name: "成员" })).toBeVisible();
  });

  it("shows the general settings, routes, IP pools and DNS", async () => {
    renderPanel(new MockApiClient());

    const general = await screen.findByRole("region", { name: "基本设置" });
    for (const [label, value] of [
      ["名称", "example-lab"],
      ["访问控制", "私有（需批准）"],
      ["IPv4 自动分配", "开启"],
      ["IPv6 自动分配", "关闭"],
      ["MTU", "2800"],
      ["多播接收上限", "32"],
      ["广播", "开启"],
    ]) {
      expect(within(general).getByText(label).closest("div")).toHaveTextContent(value!);
    }

    const routes = within(section("路由")).getAllByRole("listitem");
    expect(routes).toHaveLength(2);
    expect(routes[0]).toHaveTextContent("192.0.2.0/24");
    expect(routes[0]).toHaveTextContent("本网络");
    expect(routes[1]).toHaveTextContent("198.51.100.0/24");
    expect(routes[1]).toHaveTextContent("经 192.0.2.20");

    expect(within(section("IP 池")).getByRole("listitem")).toHaveTextContent("192.0.2.1 – 192.0.2.254");

    const dns = section("DNS");
    expect(dns).toHaveTextContent("lab.example.com");
    expect(dns).toHaveTextContent("192.0.2.53");
    expect(dns).toHaveTextContent("2001:db8::53");
  });

  it("shows flow rules, capabilities and tags read-only, and no inputs until editing", async () => {
    renderPanel(new MockApiClient());

    const rules = await screen.findByRole("region", { name: "流规则" });
    expect(within(rules).getByText(/"type": "ACTION_DROP"/)).toBeInTheDocument();
    expect(section("Capabilities")).toHaveTextContent("无");
    expect(section("Tags")).toHaveTextContent("无");
    expect(screen.getByText(/只读/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /保存/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "编辑" })).toBeInTheDocument();
  });

  it("shows unset DNS as not set", async () => {
    const api = new MockApiClient();
    const snapshot = await api.networkConfig();
    vi.spyOn(api, "networkConfig").mockResolvedValue({ ...snapshot, config: { ...snapshot.config, dns: null } });
    renderPanel(api);

    await screen.findByRole("region", { name: "DNS" });
    expect(section("DNS")).toHaveTextContent("未设置");
  });

  it("lists every enabled IPv6 mode", async () => {
    const api = new MockApiClient();
    const snapshot = await api.networkConfig();
    vi.spyOn(api, "networkConfig").mockResolvedValue({
      ...snapshot,
      config: { ...snapshot.config, v6AssignMode: { zt: true, "6plane": true, rfc4193: false } },
    });
    renderPanel(api);

    const general = await screen.findByRole("region", { name: "基本设置" });
    expect(within(general).getByText("IPv6 自动分配").closest("div")).toHaveTextContent("ZeroTier 地址池、6PLANE");
  });

  it("renders in English", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    renderPanel(new MockApiClient());

    expect(await screen.findByRole("heading", { name: "Network config" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Routes" })).toHaveTextContent("via 192.0.2.20");
    expect(screen.getByText("Multicast recipient limit")).toBeInTheDocument();
  });

  it("reports a load failure with a retry", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    api.failNext(500);
    renderPanel(api);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载网络配置");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("example-lab")).toBeInTheDocument();
  });

  it("hides the entry when the backend does not declare networkConfig", async () => {
    const api = new MockApiClient();
    const capabilities = vi.spyOn(api, "capabilities").mockResolvedValue(["audit"]);
    const read = vi.spyOn(api, "networkConfig");
    renderConsole(api);

    expect(await screen.findByRole("heading", { name: "成员" })).toBeInTheDocument();
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(await screen.findByRole("tab", { name: "审计" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "网络配置" })).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it("offers the config entry next to members and audit even when audit is not declared", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "capabilities").mockResolvedValue(["networkConfig"]);
    renderConsole(api);

    expect(await screen.findByRole("tab", { name: "网络配置" })).toBeInTheDocument();
    // The audit timeline always carries Registry events, so its entry does not depend on the capability.
    expect(screen.getByRole("tab", { name: "审计" })).toBeInTheDocument();
  });

  it("hides the entry on a backend that predates capabilities", async () => {
    const api = new MockApiClient("legacy-backend");
    const capabilities = vi.spyOn(api, "capabilities");
    renderConsole(api);

    expect(await screen.findByRole("heading", { name: "成员" })).toBeInTheDocument();
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(screen.queryByRole("tab", { name: "网络配置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

async function startEditing(api: MockApiClient, memberNames?: ReadonlyMap<string, string>) {
  const user = userEvent.setup();
  render(<AppProviders><NetworkConfigPanel api={api} memberNames={memberNames} /></AppProviders>);
  await user.click(await screen.findByRole("button", { name: "编辑" }));
  return user;
}

function diffRows() {
  return within(screen.getByRole("region", { name: "确认更改" })).getAllByRole("listitem");
}

describe("network config editing", () => {
  it("edits settings, shows only the changed fields for confirmation, then saves them", async () => {
    const api = new MockApiClient();
    const save = vi.spyOn(api, "updateNetworkConfig");
    const user = await startEditing(api);

    expect(screen.queryByRole("textbox", { name: /流规则/ })).not.toBeInTheDocument();
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    await user.click(screen.getByRole("checkbox", { name: "广播" }));
    await user.click(screen.getByRole("button", { name: "检查更改" }));

    const rows = diffRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("MTU");
    expect(rows[0]).toHaveTextContent("2800");
    expect(rows[0]).toHaveTextContent("1400");
    expect(rows[1]).toHaveTextContent("广播");
    expect(rows[1]).toHaveTextContent("开启");
    expect(rows[1]).toHaveTextContent("关闭");
    expect(save).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "确认保存" }));

    expect(await screen.findByRole("status")).toHaveTextContent("网络配置已保存");
    expect(save).toHaveBeenCalledWith("mock-config-revision-1", { mtu: 1400, enableBroadcast: false });
    const general = screen.getByRole("region", { name: "基本设置" });
    expect(within(general).getByText("MTU").closest("div")).toHaveTextContent("1400");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("goes back from the confirmation to the form with the edits kept", async () => {
    const api = new MockApiClient();
    const user = await startEditing(api);

    await user.clear(screen.getByRole("textbox", { name: "名称" }));
    await user.type(screen.getByRole("textbox", { name: "名称" }), "renamed-lab");
    await user.click(screen.getByRole("button", { name: "检查更改" }));
    expect(diffRows()[0]).toHaveTextContent("example-lab");
    expect(diffRows()[0]).toHaveTextContent("renamed-lab");

    await user.click(screen.getByRole("button", { name: "返回修改" }));
    expect(screen.getByRole("textbox", { name: "名称" })).toHaveValue("renamed-lab");
  });

  it("does not offer a confirmation when nothing changed", async () => {
    const user = await startEditing(new MockApiClient());
    await user.click(screen.getByRole("button", { name: "检查更改" }));
    expect(screen.queryByRole("region", { name: "确认更改" })).not.toBeInTheDocument();
    expect(screen.getByText("没有需要保存的更改。")).toBeInTheDocument();
  });

  it("cancels editing without saving", async () => {
    const api = new MockApiClient();
    const save = vi.spyOn(api, "updateNetworkConfig");
    const user = await startEditing(api);
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it("edits routes, IP pools and DNS", async () => {
    const api = new MockApiClient();
    const save = vi.spyOn(api, "updateNetworkConfig");
    const user = await startEditing(api);

    await user.click(screen.getByRole("button", { name: "删除路由 2" }));
    await user.click(screen.getByRole("button", { name: "添加路由" }));
    await user.type(screen.getByRole("textbox", { name: "路由 2 目标" }), "203.0.113.0/24");
    await user.type(screen.getByRole("textbox", { name: "路由 2 网关" }), "192.0.2.30");
    await user.clear(screen.getByRole("textbox", { name: "IP 池 1 结束" }));
    await user.type(screen.getByRole("textbox", { name: "IP 池 1 结束" }), "192.0.2.200");
    await user.clear(screen.getByRole("textbox", { name: "DNS 服务器" }));
    await user.type(screen.getByRole("textbox", { name: "DNS 服务器" }), "192.0.2.53, 192.0.2.54");
    await user.click(screen.getByRole("button", { name: "检查更改" }));

    expect(diffRows().map((row) => row.querySelector("h3")?.textContent)).toEqual(["路由", "IP 池", "DNS"]);
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    await screen.findByRole("status");
    expect(save).toHaveBeenCalledWith("mock-config-revision-1", {
      routes: [{ target: "192.0.2.0/24", via: null }, { target: "203.0.113.0/24", via: "192.0.2.30" }],
      ipAssignmentPools: [{ ipRangeStart: "192.0.2.1", ipRangeEnd: "192.0.2.200" }],
      dns: { domain: "lab.example.com", servers: ["192.0.2.53", "192.0.2.54"] },
    });
  });

  it("says the config has been changed on a revision conflict, and reloads the latest", async () => {
    const api = new MockApiClient();
    const user = await startEditing(api);
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    await user.click(screen.getByRole("button", { name: "检查更改" }));

    const { revision } = await api.networkConfig();
    await api.updateNetworkConfig(revision, { name: "changed-elsewhere" });
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("配置已被修改");
    expect(screen.getByRole("button", { name: "确认保存" })).toBeDisabled();
    await user.click(within(alert).getByRole("button", { name: "重新加载" }));

    expect(await screen.findByText("changed-elsewhere")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect((await api.networkConfig()).config.mtu).toBe(2800);
  });

  it("locates a rejected route to its row", async () => {
    const api = new MockApiClient();
    rejectSave(api, 400, "invalid_config_field", { field: "routes", index: 1 });
    const user = await reviewMtuChange(api);
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    const target = await screen.findByRole("textbox", { name: "路由 2 目标" });
    expect(target).toHaveAttribute("aria-invalid", "true");
    expect(target).toHaveAccessibleDescription(/此值无效/);
    expect(target).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "路由 1 目标" })).not.toHaveAttribute("aria-invalid");
  });

  it("lists the authorized Members a route change would leave uncovered, by name", async () => {
    const api = new MockApiClient();
    rejectSave(api, 422, "members_outside_routes", {
      field: "routes",
      members: [{ nodeId: "a1b2c3d4e5", ips: ["192.0.2.10"] }, { nodeId: "0f0f0f0f0f", ips: ["192.0.2.11"] }],
    });
    const user = await reviewMtuChange(api, new Map([["a1b2c3d4e5", "studio-laptop"]]));
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    const routes = await screen.findByRole("group", { name: "路由" });
    expect(routes).toHaveAccessibleDescription(/不再被任何路由覆盖/);
    const affected = within(routes).getAllByRole("listitem").filter((item) => item.closest(".config-affected"));
    expect(affected).toHaveLength(2);
    expect(affected[0]).toHaveTextContent("studio-laptop");
    expect(affected[0]).toHaveTextContent("a1b2c3d4e5");
    expect(affected[0]).toHaveTextContent("192.0.2.10");
    expect(affected[1]).toHaveTextContent("0f0f0f0f0f");
  });

  it("opens an affected Member's detail drawer from the console", async () => {
    const api = new MockApiClient();
    rejectSave(api, 422, "members_outside_routes", { field: "routes", members: [{ nodeId: "b1c2d3e4f5", ips: ["192.0.2.20"] }] });
    const user = userEvent.setup();
    renderConsole(api);
    await user.click(await screen.findByRole("tab", { name: "网络配置" }));
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    await user.click(screen.getByRole("button", { name: "检查更改" }));
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    const routes = await screen.findByRole("group", { name: "路由" });
    await user.click(within(routes).getByRole("button", { name: /Studio Mac/ }));
    expect(await screen.findByRole("dialog", { name: "Studio Mac" })).toBeInTheDocument();
  });

  it("shows a problem found in the draft at its field instead of asking for confirmation", async () => {
    const api = new MockApiClient();
    const save = vi.spyOn(api, "updateNetworkConfig");
    const user = await startEditing(api);
    await user.clear(screen.getByRole("textbox", { name: "DNS 服务器" }));
    await user.click(screen.getByRole("button", { name: "检查更改" }));

    expect(screen.getByRole("group", { name: "DNS" })).toHaveAccessibleDescription(/同时填写或同时留空/);
    expect(screen.queryByRole("region", { name: "确认更改" })).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it("reports a read-back mismatch with a reload", async () => {
    const api = new MockApiClient();
    rejectSave(api, 502, "controller_state_mismatch", {});
    const user = await reviewMtuChange(api);
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Controller 没有按预期保存配置");
    expect(within(alert).getByRole("button", { name: "重新加载" })).toBeInTheDocument();
  });

  it("edits in English", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    const api = new MockApiClient();
    render(<AppProviders><NetworkConfigPanel api={api} /></AppProviders>);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    await user.click(screen.getByRole("button", { name: "Review changes" }));
    expect(screen.getByRole("region", { name: "Confirm changes" })).toHaveTextContent("1400");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Network config saved.");
  });

  it("uses primary button styling for Review changes and Confirm & save", async () => {
    const api = new MockApiClient();
    const user = await startEditing(api);

    const cancel = screen.getByRole("button", { name: "取消" });
    const review = screen.getByRole("button", { name: "检查更改" });
    expect(cancel).toHaveClass("button-secondary");
    expect(review).toHaveClass("button-primary");

    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    await user.click(review);

    expect(screen.getByRole("button", { name: "返回修改" })).toHaveClass("button-secondary");
    expect(screen.getByRole("button", { name: "确认保存" })).toHaveClass("button-primary");
  });

  it("renders visible column headers, per-row mobile labels, and IPv6 mode guidance", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    const api = new MockApiClient();
    const user = userEvent.setup();
    render(<AppProviders><NetworkConfigPanel api={api} /></AppProviders>);
    await user.click(await screen.findByRole("button", { name: "Edit" }));

    const v6Group = screen.getByRole("group", { name: "IPv6 auto-assign" });
    expect(within(v6Group).getByRole("checkbox", { name: "ZeroTier pool" })).toBeInTheDocument();
    expect(within(v6Group).getByRole("checkbox", { name: "6PLANE" })).toBeInTheDocument();
    expect(within(v6Group).getByRole("checkbox", { name: "RFC 4193" })).toBeInTheDocument();
    expect(v6Group).toHaveTextContent(/6PLANE/);
    expect(v6Group).toHaveTextContent(/RFC 4193/);

    const routesGroup = screen.getByRole("group", { name: "Routes" });
    const routeHeaders = routesGroup.querySelector(".config-edit-headers");
    expect(routeHeaders).toHaveTextContent("Target CIDR");
    expect(routeHeaders).toHaveTextContent("Gateway");
    await user.click(within(routesGroup).getByRole("button", { name: "Add route" }));
    const newRouteRow = within(routesGroup).getAllByRole("listitem")[2];
    expect(newRouteRow.querySelectorAll(".config-edit-mobile-label")).toHaveLength(2);
    expect(newRouteRow).toHaveTextContent("Target CIDR");
    expect(newRouteRow).toHaveTextContent("Gateway");

    const poolsGroup = screen.getByRole("group", { name: "IP pools" });
    const poolHeaders = poolsGroup.querySelector(".config-edit-headers");
    expect(poolHeaders).toHaveTextContent("Range start");
    expect(poolHeaders).toHaveTextContent("Range end");
    await user.click(within(poolsGroup).getByRole("button", { name: "Add IP pool" }));
    const newPoolRow = within(poolsGroup).getAllByRole("listitem")[1];
    expect(newPoolRow.querySelectorAll(".config-edit-mobile-label")).toHaveLength(2);
    expect(newPoolRow).toHaveTextContent("Range start");
    expect(newPoolRow).toHaveTextContent("Range end");
  });

  it("reports dirty state via onDirtyChange and shows an unsaved indicator until revert, cancel, save, or unmount", async () => {
    const api = new MockApiClient();
    const onDirtyChange = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<AppProviders><NetworkConfigPanel api={api} onDirtyChange={onDirtyChange} /></AppProviders>);

    await user.click(await screen.findByRole("button", { name: "编辑" }));
    expect(onDirtyChange).not.toHaveBeenCalled();
    expect(screen.queryByText("有未保存的更改")).not.toBeInTheDocument();

    const mtu = screen.getByRole("textbox", { name: "MTU" });
    await user.clear(mtu);
    await user.type(mtu, "1400");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText("有未保存的更改")).toBeInTheDocument();

    // Reverting to original value clears dirty state
    await user.clear(mtu);
    await user.type(mtu, "2800");
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByText("有未保存的更改")).not.toBeInTheDocument();

    // Canceling clears dirty state
    await user.clear(mtu);
    await user.type(mtu, "1500");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Saving clears dirty state
    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole("button", { name: "检查更改" }));
    await user.click(screen.getByRole("button", { name: "确认保存" }));
    expect(await screen.findByText("网络配置已保存。")).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Unmounting while dirty resets dirty state to false
    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.clear(screen.getByRole("textbox", { name: "MTU" }));
    await user.type(screen.getByRole("textbox", { name: "MTU" }), "1300");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

function rejectSave(api: MockApiClient, status: number, code: string, details: ApiErrorDetails) {
  vi.spyOn(api, "updateNetworkConfig").mockRejectedValue(
    new ApiError({ status, code, message: code, requestId: "req-test", details }),
  );
}

async function reviewMtuChange(api: MockApiClient, memberNames?: ReadonlyMap<string, string>) {
  const user = await startEditing(api, memberNames);
  await user.clear(screen.getByRole("textbox", { name: "MTU" }));
  await user.type(screen.getByRole("textbox", { name: "MTU" }), "1400");
  await user.click(screen.getByRole("button", { name: "检查更改" }));
  return user;
}
