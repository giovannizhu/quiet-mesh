import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type AdminNetwork, type DeploymentInfo, type PortalApi } from "@/domain/types";
import { AdminScreen } from "@/components/admin-screen";
import { AdminSetupScreen } from "@/components/admin-setup-screen";
import { AdminLoginScreen } from "@/components/admin-login-screen";
import { PublicDirectoryScreen } from "@/components/public-directory-screen";
import { InsecureHttpBanner } from "@/components/insecure-http-banner";
import { AppProviders } from "@/components/providers";

// Docker deployment first run and access settings: the Admin Setup page, "claim it myself"
// next to a fresh claim link, the sign-in-only home page, and the plain-HTTP warning.

const NETWORK_A = "deadbeef00c0ffee";

const api = {
  deploymentInfo: vi.fn(),
  publicNetworks: vi.fn(),
  adminSetup: vi.fn(),
  adminLogin: vi.fn(),
  adminSession: vi.fn(),
  adminNetworks: vi.fn(),
  issueGrant: vi.fn(),
};

const apis = { portal: () => api as unknown as PortalApi };

function deployment(value: Partial<DeploymentInfo>): DeploymentInfo {
  return { deployment: "docker", publicDirectory: false, insecureHttp: false, ...value };
}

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

function apiError(status: number, code: string): ApiError {
  return new ApiError({ status, code, message: code, requestId: "r1" });
}

beforeEach(() => {
  api.deploymentInfo.mockResolvedValue(deployment({}));
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
  api.adminNetworks.mockResolvedValue({ networks: [pending], discovered: [], discoveryUnavailable: false });
  api.issueGrant.mockResolvedValue({
    id: "grant-1",
    purpose: "claim",
    expiresAt: Date.now() + 60_000,
    setupUrl: "https://console.test/setup/#token=example-claim-token",
  });
});

afterEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("Admin Setup page", () => {
  it("chooses the Admin password with the token from the link and leaves the token out of the address bar", async () => {
    const user = userEvent.setup();
    api.adminSetup.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
    window.history.replaceState(null, "", "/admin/setup/#token=example-admin-setup-token");
    render(<AppProviders api={apis}><AdminSetupScreen /></AppProviders>);

    await user.type(await screen.findByLabelText("管理员密码"), "admin-password-example");
    await user.type(screen.getByLabelText("确认管理员密码"), "admin-password-example");
    await user.click(screen.getByRole("button", { name: "设置管理员密码" }));

    expect(api.adminSetup).toHaveBeenCalledWith({ token: "example-admin-setup-token", password: "admin-password-example" });
    expect(window.location.hash).toBe("");
  });

  it("refuses mismatched passwords without using the link", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/admin/setup/#token=example-admin-setup-token");
    render(<AppProviders api={apis}><AdminSetupScreen /></AppProviders>);

    await user.type(await screen.findByLabelText("管理员密码"), "admin-password-example");
    await user.type(screen.getByLabelText("确认管理员密码"), "admin-password-different");
    await user.click(screen.getByRole("button", { name: "设置管理员密码" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("两次输入的密码不一致。");
    expect(api.adminSetup).not.toHaveBeenCalled();
  });

  it("explains a used or expired link and how to get a new one", async () => {
    const user = userEvent.setup();
    api.adminSetup.mockRejectedValue(apiError(410, "grant_unavailable"));
    window.history.replaceState(null, "", "/admin/setup/#token=example-admin-setup-token");
    render(<AppProviders api={apis}><AdminSetupScreen /></AppProviders>);

    await user.type(await screen.findByLabelText("管理员密码"), "admin-password-example");
    await user.type(screen.getByLabelText("确认管理员密码"), "admin-password-example");
    await user.click(screen.getByRole("button", { name: "设置管理员密码" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("重启容器");
  });
});

describe("Admin login before first-run setup", () => {
  it("points to the Admin Setup link in the container logs", async () => {
    const user = userEvent.setup();
    api.adminLogin.mockRejectedValue(apiError(409, "admin_setup_required"));
    render(<AppProviders api={apis}><AdminLoginScreen /></AppProviders>);

    await user.type(screen.getByLabelText("管理员密码"), "anything-example");
    await user.click(screen.getByRole("button", { name: "进入注册表" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("容器日志");
  });
});

describe("Claim it myself", () => {
  async function issueClaimLink() {
    const user = userEvent.setup();
    render(<AppProviders api={apis}><AdminScreen /></AppProviders>);
    const row = (await screen.findByText(NETWORK_A)).closest("article")!;
    await user.click(within(row).getByRole("button", { name: "生成认领链接" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("再次输入管理员密码"), "admin-password-example");
    await user.click(within(dialog).getByRole("button", { name: "生成认领链接" }));
    return screen.findByRole("dialog", { name: "一次性链接已生成" });
  }

  it("offers the Docker deployment's Admin a link straight into the claim page", async () => {
    const dialog = await issueClaimLink();

    const claim = within(dialog).getByRole("link", { name: "由我认领" });
    expect(claim).toHaveAttribute("href", "https://console.test/setup/#token=example-claim-token");
    expect(within(dialog).getByText(/网络密码与管理员密码相互独立/u)).toBeInTheDocument();
  });

  it("is not offered in the Cloudflare deployment", async () => {
    api.deploymentInfo.mockResolvedValue(deployment({ deployment: "cloudflare", publicDirectory: true }));

    const dialog = await issueClaimLink();

    expect(within(dialog).queryByRole("link", { name: "由我认领" })).not.toBeInTheDocument();
  });
});

describe("Home page without the public directory", () => {
  it("shows only the sign-in entry when PUBLIC_DIRECTORY is off", async () => {
    api.publicNetworks.mockRejectedValue(apiError(404, "public_directory_disabled"));

    render(<AppProviders api={apis}><PublicDirectoryScreen /></AppProviders>);

    expect(await screen.findByLabelText("Network ID")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "管理员入口" })).toHaveAttribute("href", expect.stringMatching(/^\/admin\/login\/?$/u));
    expect(screen.queryByText("选择你的静域")).not.toBeInTheDocument();
  });

  it("rejects a malformed Network ID before leaving the page", async () => {
    const user = userEvent.setup();
    api.publicNetworks.mockRejectedValue(apiError(404, "public_directory_disabled"));
    render(<AppProviders api={apis}><PublicDirectoryScreen /></AppProviders>);

    await user.type(await screen.findByLabelText("Network ID"), "not-a-network");
    await user.click(screen.getByRole("button", { name: "进入网络" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("INSECURE_HTTP warning", () => {
  it("shows a permanent warning when the console runs over plain HTTP", async () => {
    api.deploymentInfo.mockResolvedValue(deployment({ insecureHttp: true }));

    render(<AppProviders api={apis}><InsecureHttpBanner /></AppProviders>);

    expect(await screen.findByRole("status")).toHaveTextContent("HTTP");
  });

  it("shows nothing otherwise", async () => {
    render(<AppProviders api={apis}><InsecureHttpBanner /></AppProviders>);

    await waitFor(() => expect(api.deploymentInfo).toHaveBeenCalled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
