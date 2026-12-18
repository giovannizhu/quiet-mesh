import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type AdminNetwork, type DeploymentInfo, type PortalApi } from "@/domain/types";
import { AdminScreen } from "@/components/admin-screen";
import { AppProviders } from "@/components/providers";
import { localeStorageKey } from "@/i18n/config";

// The Admin re-enters the Admin password to issue a Setup link or delete a Network; a wrong
// password must read as a wrong password, not as an expired session. In the Docker deployment
// (ADR-0003) there is no backend to rebind, so rebind links are not offered.

const NETWORK_A = "deadbeef00c0ffee";

const api = {
  adminSession: vi.fn(),
  adminNetworks: vi.fn(),
  issueGrant: vi.fn(),
  deleteNetwork: vi.fn(),
  deploymentInfo: vi.fn(),
};

const apis = { portal: () => api as unknown as PortalApi };

const active: AdminNetwork = {
  networkId: NETWORK_A,
  publicRef: "ExampleRef0123456789ab",
  maskedNetworkId: "************ffee",
  status: "active",
  privateLabel: "example-lab",
  configured: true,
  verified: true,
  revision: 4,
  createdAt: 1,
  updatedAt: 1,
  activeGrant: null,
};

function deployment(kind: DeploymentInfo["deployment"]): DeploymentInfo {
  return { deployment: kind, publicDirectory: kind === "cloudflare", insecureHttp: false };
}

// What the BFF answers a wrong Admin password on grant and delete.
const reauthenticationFailed = new ApiError({ status: 403, code: "reauthentication_failed", message: "wrong", requestId: "r1" });

beforeEach(() => {
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
  api.adminNetworks.mockResolvedValue({ networks: [active], discovered: [], discoveryUnavailable: false });
  api.deploymentInfo.mockResolvedValue(deployment("cloudflare"));
});

afterEach(() => {
  window.localStorage.clear();
  vi.resetAllMocks();
});

async function networkRow() {
  render(<AppProviders api={apis}><AdminScreen /></AppProviders>);
  return (await screen.findByText(NETWORK_A)).closest("article")!;
}

describe("Admin registry: wrong Admin password", () => {
  it("says the password is wrong when issuing a Setup link", async () => {
    const user = userEvent.setup();
    api.issueGrant.mockRejectedValue(reauthenticationFailed);
    const row = await networkRow();

    await user.click(within(row).getByRole("button", { name: "生成重置链接" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("再次输入管理员密码"), "wrong-password-example");
    await user.click(within(dialog).getByRole("button", { name: "生成重置链接" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("管理员密码错误，请重新输入。");
    expect(within(dialog).queryByText(/会话已过期/u)).not.toBeInTheDocument();
  });

  it("says the password is wrong when deleting a Network, in English too", async () => {
    window.localStorage.setItem(localeStorageKey, "en");
    const user = userEvent.setup();
    api.deleteNetwork.mockRejectedValue(reauthenticationFailed);
    const row = await networkRow();

    await user.click(within(row).getByRole("button", { name: "Delete network" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Enter the administrator password again"), "wrong-password-example");
    await user.type(within(dialog).getByLabelText(`Type the full Network ID ${NETWORK_A} to continue`), NETWORK_A);
    await user.click(within(dialog).getByRole("button", { name: "Delete network" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The administrator password is incorrect. Enter it again.");
  });
});

describe("Admin registry: rebind links", () => {
  it("offers a rebind link for an active Network in the Cloudflare deployment", async () => {
    const row = await networkRow();

    expect(await within(row).findByRole("button", { name: "生成重绑链接" })).toBeInTheDocument();
  });

  it("does not offer a rebind link in the Docker deployment", async () => {
    api.deploymentInfo.mockResolvedValue(deployment("docker"));
    const row = await networkRow();

    await waitFor(() => expect(api.deploymentInfo).toHaveBeenCalled());
    expect(within(row).getByRole("button", { name: "生成重置链接" })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "生成重绑链接" })).not.toBeInTheDocument();
  });
});
