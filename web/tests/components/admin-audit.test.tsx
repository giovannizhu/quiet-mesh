import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type AdminAuditEvent, type AdminAuditPage, type PortalApi } from "@/domain/types";
import { AdminAuditScreen } from "@/components/admin-audit-screen";
import { AppProviders } from "@/components/providers";

// The Admin audit view lists Registry events across every Network. The Admin API it is
// given has no member methods at all, so any attempt to read member audit would throw.

const api = {
  adminSession: vi.fn(),
  adminAuditEvents: vi.fn(),
  adminLogout: vi.fn(),
};

const apis = { portal: () => api as unknown as PortalApi };

const NOW = Date.now();

function event(id: string, type: AdminAuditEvent["type"], ageMs: number, extra: Partial<AdminAuditEvent> = {}): AdminAuditEvent {
  return { id, type, timestampMs: NOW - ageMs, maskedNetworkId: "************ffee", privateLabel: "Production", actor: "admin", ...extra };
}

function page(events: AdminAuditEvent[], nextCursor: string | null = null): AdminAuditPage {
  return { events, nextCursor };
}

function rows() {
  return within(screen.getByRole("list", { name: "审计事件" })).getAllByRole("listitem");
}

const replace = vi.fn();

beforeEach(() => {
  vi.stubGlobal("location", { ...window.location, replace });
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Admin Registry audit view", () => {
  it("lists Registry events with the masked Network ID and private label", async () => {
    api.adminAuditEvents.mockResolvedValue(page([
      event("e3", "grant.reset.issued", 1_000),
      event("e2", "network.deleted", 2_000, { maskedNetworkId: "************0909", privateLabel: null }),
      event("e1", "network.created", 3_000, { maskedNetworkId: null, privateLabel: null }),
    ]));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);

    expect(await screen.findByRole("heading", { name: "注册表审计" })).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[0]).toHaveTextContent("已生成重置链接");
    expect(rows()[0]).toHaveTextContent("Production");
    expect(rows()[0]).toHaveTextContent("************ffee");
    expect(rows()[1]).toHaveTextContent("已删除网络");
    expect(rows()[1]).toHaveTextContent("************0909");
    expect(rows()[2]).toHaveTextContent("已添加网络");
    expect(screen.getByRole("link", { name: "返回注册表" })).toHaveAttribute("href", expect.stringMatching(/^\/admin\/?$/));
  });

  it("shows who made each Registry change, and a dash for an event whose role names nobody", async () => {
    api.adminAuditEvents.mockResolvedValue(page([
      event("e4", "grant.claim.consumed", 1_000, { actor: "owner" }),
      event("e3", "grant.claim.issued", 2_000, { actor: "admin" }),
      event("e2", "network.created", 3_000, { actor: "system" }),
      event("e1", "network.created", 4_000, { actor: null }),
    ]));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);

    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows().map((row) => row.querySelector(".audit-actor")?.textContent)).toEqual([
      "操作者：owner", "操作者：管理员", "操作者：系统", "操作者：—",
    ]);
  });

  it("offers only Registry event types as filters", async () => {
    const user = userEvent.setup();
    api.adminAuditEvents.mockResolvedValue(page([event("e1", "network.created", 1_000)]));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);
    await waitFor(() => expect(rows()).toHaveLength(1));

    const typeFilter = screen.getByRole("combobox", { name: "事件类型" });
    const values = within(typeFilter).getAllByRole("option").map((option) => option.getAttribute("value"));
    expect(values).toContain("network.disabled");
    expect(values).toContain("network.bearer_rotated");
    expect(values.some((value) => value?.startsWith("member."))).toBe(false);

    api.adminAuditEvents.mockResolvedValue(page([]));
    await user.selectOptions(typeFilter, "network.disabled");
    expect(await screen.findByText("没有符合筛选条件的事件。")).toBeInTheDocument();
    expect(api.adminAuditEvents).toHaveBeenLastCalledWith(expect.objectContaining({ types: ["network.disabled"] }));

    await user.selectOptions(screen.getByRole("combobox", { name: "时间范围" }), "7d");
    await waitFor(() => expect(api.adminAuditEvents.mock.lastCall![0].sinceMs).toBeGreaterThan(NOW - 7 * 86_400_000 - 5_000));
  });

  it("loads further pages with the cursor", async () => {
    const user = userEvent.setup();
    api.adminAuditEvents
      .mockResolvedValueOnce(page([event("e2", "network.active", 1_000)], "1700000000000~e2"))
      .mockResolvedValueOnce(page([event("e1", "network.created", 2_000)]));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);

    await waitFor(() => expect(rows()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(api.adminAuditEvents).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "1700000000000~e2" }));
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();
  });

  it("reports a load failure with a retry", async () => {
    const user = userEvent.setup();
    api.adminAuditEvents
      .mockRejectedValueOnce(new ApiError({ status: 500, code: "upstream_unavailable", message: "x", requestId: "" }))
      .mockResolvedValue(page([event("e1", "network.created", 1_000)]));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载审计事件");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it("is reachable from the Network registry", async () => {
    const { AdminScreen } = await import("@/components/admin-screen");
    Object.assign(api, { adminNetworks: vi.fn().mockResolvedValue({ networks: [], discovered: [], discoveryUnavailable: false }) });
    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);
    expect(await screen.findByRole("link", { name: "审计" })).toHaveAttribute("href", expect.stringMatching(/^\/admin\/audit\/?$/));
  });

  it("sends a visitor without an Admin session to the Admin login", async () => {
    api.adminSession.mockResolvedValue({ authenticated: false, expiresAtMs: null, context: null });
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/admin/login/?reason=session"));
    expect(api.adminAuditEvents).not.toHaveBeenCalled();
  });

  it("sends an expired Admin session to the Admin login", async () => {
    api.adminAuditEvents.mockRejectedValue(new ApiError({ status: 401, code: "admin_session_expired", message: "x", requestId: "" }));
    render(<AppProviders api={apis}><AdminAuditScreen /></AppProviders>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/admin/login/?reason=expired"));
  });
});
