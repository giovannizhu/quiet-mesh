import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { ConnectivityPanel } from "@/components/connectivity-panel";
import { ConsoleScreen } from "@/components/console-screen";
import { AppProviders } from "@/components/providers";
import type { ConnectivityPeer, ConnectivitySnapshot } from "@/domain/types";
import { localeStorageKey } from "@/i18n/config";

const networkId = mockNetworkContext.networkId;

function renderConsole(api: MockApiClient) {
  return render(
    <AppProviders api={{ frontend: () => api }}>
      <ConsoleScreen networkId={networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

function renderPanel(api: MockApiClient, refreshKey = 0) {
  return render(<AppProviders><ConnectivityPanel api={api} refreshKey={refreshKey} /></AppProviders>);
}

function peer(nodeId: string, pathType: ConnectivityPeer["pathType"], online: boolean, extra: Partial<ConnectivityPeer> = {}): ConnectivityPeer {
  return { nodeId, name: "", pathType, latency: pathType === "direct" ? 20 : null, version: "1.14.2", online, ...extra };
}

function snapshot(peers: ConnectivityPeer[]): ConnectivitySnapshot {
  return { observedAtMs: Date.now(), peerTelemetry: { status: "ok" }, peers, roots: [] };
}

function ratio() {
  return screen.findByRole("region", { name: "直连 / 中继比例" });
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("connectivity panel", () => {
  it("opens from the console when the backend declares peers", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "连接" }));

    expect(await screen.findByRole("heading", { name: "连接" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "成员" })).not.toBeInTheDocument();
  });

  it("lists member Peers with path type, latency and client version", async () => {
    renderPanel(new MockApiClient());

    const links = await screen.findByRole("region", { name: "成员链路" });
    const rows = within(links).getAllByRole("listitem");
    const nas = rows.find((row) => row.textContent?.includes("Office NAS"))!;
    expect(nas).toHaveTextContent("c1d2e3f4a5");
    expect(nas).toHaveTextContent("直连");
    expect(nas).toHaveTextContent("23 ms");
    expect(nas).toHaveTextContent("1.14.2");
    const relayed = rows.find((row) => row.textContent?.includes("a1b2c3d4e5"))!;
    expect(relayed).toHaveTextContent("经 Root 中继");
    const offline = rows.find((row) => row.textContent?.includes("Studio Mac"))!;
    expect(offline).toHaveTextContent("离线");
  });

  it("shows the Controller's Roots with role and stable endpoints", async () => {
    renderPanel(new MockApiClient());

    const roots = within(await screen.findByRole("region", { name: "Root" })).getAllByRole("listitem");
    expect(roots).toHaveLength(2);
    expect(roots[0]).toHaveTextContent("Planet");
    expect(roots[0]).toHaveTextContent("203.0.113.1/9993");
    expect(roots[1]).toHaveTextContent("Moon");
    expect(roots[1]).toHaveTextContent("203.0.113.50/9993");
  });

  it("counts only online members in the direct / relayed ratio", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "peers").mockResolvedValue(snapshot([
      peer("aaaaaaaaa1", "direct", true),
      peer("aaaaaaaaa2", "direct", true),
      peer("aaaaaaaaa3", "relayed", true),
      peer("aaaaaaaaa4", "direct", false),
      peer("aaaaaaaaa5", "direct", false),
    ]));
    renderPanel(api);

    const region = await ratio();
    expect(within(region).getByText("在线成员").closest("div")).toHaveTextContent("3");
    expect(within(region).getByText("直连").closest("div")).toHaveTextContent("2 · 67%");
    expect(within(region).getByText("中继").closest("div")).toHaveTextContent("1 · 33%");
  });

  it("shows no percentages while no member is online", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "peers").mockResolvedValue(snapshot([peer("aaaaaaaaa4", "direct", false)]));
    renderPanel(api);

    const region = await ratio();
    expect(within(region).getByText("在线成员").closest("div")).toHaveTextContent("0");
    expect(within(region).getByText("直连").closest("div")).toHaveTextContent("0 · —");
  });

  it("explains when the Controller's peer table is unavailable", async () => {
    const api = new MockApiClient();
    vi.spyOn(api, "peers").mockResolvedValue({ ...snapshot([]), peerTelemetry: { status: "unavailable" } });
    renderPanel(api);

    expect(await screen.findByRole("status")).toHaveTextContent("暂时无法读取 Controller 的 Peer 表");
  });

  it("offers a retry when loading fails", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const read = vi.spyOn(api, "peers").mockRejectedValueOnce(new Error("offline"));
    renderPanel(api);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载连接信息");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("region", { name: "成员链路" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reloads quietly whenever the member table refreshes", async () => {
    const api = new MockApiClient();
    const read = vi.spyOn(api, "peers");
    const view = renderPanel(api, 1);
    await screen.findByRole("region", { name: "成员链路" });
    expect(read).toHaveBeenCalledTimes(1);

    view.rerender(<AppProviders><ConnectivityPanel api={api} refreshKey={2} /></AppProviders>);
    expect(screen.getByRole("region", { name: "成员链路" })).toBeInTheDocument();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it("speaks English", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    renderPanel(new MockApiClient());

    expect(await screen.findByRole("heading", { name: "Connectivity" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Direct / relayed ratio" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Member links" })).toHaveTextContent("Relayed via Root");
  });

  it("hides the entry when the backend does not declare peers", async () => {
    const api = new MockApiClient();
    const capabilities = vi.spyOn(api, "capabilities").mockResolvedValue(["audit", "networkConfig"]);
    const read = vi.spyOn(api, "peers");
    renderConsole(api);

    expect(await screen.findByRole("heading", { name: "成员" })).toBeInTheDocument();
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(await screen.findByRole("tab", { name: "审计" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "连接" })).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it("opens the member detail drawer in place when clicking a peer name", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());

    await user.click(await screen.findByRole("tab", { name: "连接" }));
    const links = await screen.findByRole("region", { name: "成员链路" });
    await user.click(within(links).getByRole("button", { name: "Office NAS" }));

    expect(await screen.findByRole("dialog", { name: "Office NAS" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "连接" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("console shell adaptation and keyboard shortcuts", () => {
  it("renders a tail-preserving compact Network ID alongside the full ID", async () => {
    renderConsole(new MockApiClient());
    await screen.findByRole("heading", { name: "成员" });

    expect(screen.getByText("deadbeef00c0ffee")).toBeInTheDocument();
    expect(screen.getByText("dead…ffee")).toBeInTheDocument();
  });

  it("supports tablist roving tabIndex and Arrow/Home/End keyboard navigation", async () => {
    const user = userEvent.setup();
    renderConsole(new MockApiClient());
    const membersTab = await screen.findByRole("tab", { name: "成员" });
    const auditTab = screen.getByRole("tab", { name: "审计" });
    const notificationsTab = await screen.findByRole("tab", { name: "通知" });

    expect(screen.getByRole("tablist", { name: "控制台视图" })).toBeInTheDocument();
    expect(membersTab).toHaveAttribute("aria-selected", "true");
    expect(membersTab).toHaveAttribute("tabindex", "0");
    expect(auditTab).toHaveAttribute("tabindex", "-1");

    membersTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(auditTab).toHaveAttribute("aria-selected", "true");
    expect(auditTab).toHaveAttribute("tabindex", "0");
    expect(membersTab).toHaveAttribute("tabindex", "-1");

    await user.keyboard("{End}");
    expect(notificationsTab).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{Home}");
    expect(membersTab).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{ArrowLeft}");
    expect(notificationsTab).toHaveAttribute("aria-selected", "true");
  });

  it("supports /, r, and 1-5 shortcuts while ignoring inputs and open modals", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const readMembers = vi.spyOn(api, "members");
    renderConsole(api);
    await screen.findByRole("heading", { name: "成员" });
    await screen.findByRole("tab", { name: "通知" });
    const initialCalls = readMembers.mock.calls.length;

    await user.keyboard("2");
    expect(await screen.findByRole("heading", { name: "网络审计" })).toBeInTheDocument();

    await user.keyboard("r");
    await waitFor(() => expect(readMembers.mock.calls.length).toBeGreaterThan(initialCalls));

    await user.keyboard("/");
    const search = await screen.findByRole("searchbox", { name: "搜索名称、Node ID 或 IP" });
    expect(search).toHaveAttribute("id", "member-search-input");
    await waitFor(() => expect(search).toHaveFocus());

    // Typing shortcut keys inside the search input must not trigger tab switches.
    await user.type(search, "2r");
    expect(search).toHaveValue("2r");
    expect(screen.getByRole("tab", { name: "成员" })).toHaveAttribute("aria-selected", "true");

    // Opening a modal must block global shortcuts.
    await user.click(screen.getByRole("button", { name: "退出登录" }));
    expect(await screen.findByRole("dialog", { name: "退出当前网络？" })).toBeInTheDocument();
    await user.keyboard("2");
    expect(screen.getByRole("tab", { name: "成员" })).toHaveAttribute("aria-selected", "true");
  });

  it("requires confirmation before signing out", async () => {
    const user = userEvent.setup();
    const api = new MockApiClient();
    const logout = vi.spyOn(api, "logout").mockResolvedValue(undefined);
    renderConsole(api);
    await screen.findByRole("heading", { name: "成员" });

    await user.click(screen.getByRole("button", { name: "退出登录" }));
    const dialog = await screen.findByRole("dialog", { name: "退出当前网络？" });
    expect(logout).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "退出当前网络？" })).not.toBeInTheDocument());
    expect(logout).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "退出登录" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "退出当前网络？" });
    await user.click(within(confirmDialog).getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  });
});

describe("connectivity panel auto-refresh", () => {
  let visibility: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, "visibilityState");
  });

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("follows the member table's auto-refresh setting", async () => {
    const api = new MockApiClient();
    const read = vi.spyOn(api, "peers");
    renderConsole(api);
    await advance(0);
    fireEvent.click(screen.getByRole("tab", { name: "连接" }));
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);

    await advance(15_000);
    expect(read).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("switch", { name: /自动刷新/ }));
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
