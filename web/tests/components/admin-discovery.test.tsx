import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type AdminNetwork, type AdminNetworkDirectory, type PortalApi } from "@/domain/types";
import { AdminScreen } from "@/components/admin-screen";
import { AppProviders } from "@/components/providers";

// Docker deployment (ADR-0003): Networks on the co-located Controller that are not in the
// Registry show as not enabled; enabling one leads straight into issuing its claim link.

const NETWORK_A = "deadbeef00c0ffee";

const api = {
  adminSession: vi.fn(),
  adminNetworks: vi.fn(),
  createNetwork: vi.fn(),
  issueGrant: vi.fn(),
  deploymentInfo: vi.fn(async () => ({ deployment: "docker", publicDirectory: false, insecureHttp: false })),
};

const apis = { portal: () => api as unknown as PortalApi };

const pending: AdminNetwork = {
  networkId: NETWORK_A,
  publicRef: "ExampleRef0123456789ab",
  maskedNetworkId: "************ffee",
  status: "pending_claim",
  privateLabel: null,
  configured: false,
  verified: false,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  activeGrant: null,
};

function directory(value: Partial<AdminNetworkDirectory>): AdminNetworkDirectory {
  return { networks: [], discovered: [], discoveryUnavailable: false, ...value };
}

beforeEach(() => {
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
  api.createNetwork.mockResolvedValue(undefined);
  api.issueGrant.mockResolvedValue({
    id: "grant-1",
    purpose: "claim",
    expiresAt: Date.now() + 60_000,
    setupUrl: "https://console.test/setup/#token=example",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Admin registry: discovered Networks", () => {
  it("shows Controller Networks outside the Registry as not enabled", async () => {
    api.adminNetworks.mockResolvedValue(directory({
      discovered: [{ networkId: NETWORK_A, maskedNetworkId: "************ffee" }],
    }));

    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);

    const row = (await screen.findByText(NETWORK_A)).closest("article")!;
    expect(within(row).getByText("未启用")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "启用" })).toBeInTheDocument();
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
  });

  it("enables a discovered Network and opens its claim link dialog", async () => {
    const user = userEvent.setup();
    api.adminNetworks
      .mockResolvedValueOnce(directory({ discovered: [{ networkId: NETWORK_A, maskedNetworkId: "************ffee" }] }))
      .mockResolvedValue(directory({ networks: [pending] }));
    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);

    const row = (await screen.findByText(NETWORK_A)).closest("article")!;
    await user.click(within(row).getByRole("button", { name: "启用" }));

    expect(api.createNetwork).toHaveBeenCalledWith({ networkId: NETWORK_A, privateLabel: null });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "生成认领链接" })).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("再次输入管理员密码"), "admin-password-example");
    await user.click(within(dialog).getByRole("button", { name: "生成认领链接" }));
    await waitFor(() => expect(api.issueGrant).toHaveBeenCalledWith(NETWORK_A, {
      purpose: "claim",
      adminPassword: "admin-password-example",
      revision: 1,
    }));
  });

  it("sends the Admin to the login when enabling finds the session expired", async () => {
    const user = userEvent.setup();
    const replace = vi.fn();
    vi.stubGlobal("location", { ...window.location, replace });
    api.adminNetworks.mockResolvedValue(directory({ discovered: [{ networkId: NETWORK_A, maskedNetworkId: "************ffee" }] }));
    api.createNetwork.mockRejectedValue(new ApiError({ status: 401, code: "admin_session_expired", message: "x", requestId: "" }));
    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);

    const row = (await screen.findByText(NETWORK_A)).closest("article")!;
    await user.click(within(row).getByRole("button", { name: "启用" }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/admin/login/?reason=expired"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says so when the Controller's Networks cannot be read", async () => {
    api.adminNetworks.mockResolvedValue(directory({ discoveryUnavailable: true }));

    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);

    expect(await screen.findByText("暂时无法读取控制器上的网络，已注册的网络不受影响。")).toBeInTheDocument();
  });
});
