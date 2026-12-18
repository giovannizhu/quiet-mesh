import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AdminNetwork, AdminNetworkDirectory, PortalApi } from "@/domain/types";
import { AdminScreen } from "@/components/admin-screen";
import { AppProviders } from "@/components/providers";

// Deleting a Network purges its Notification channels on the backend, best effort; when
// that may have failed the Admin is told that notification config may remain.

const NETWORK_A = "deadbeef00c0ffee";

const api = {
  adminSession: vi.fn(),
  adminNetworks: vi.fn(),
  deleteNetwork: vi.fn(),
  deploymentInfo: vi.fn(async () => ({ deployment: "cloudflare", publicDirectory: true, insecureHttp: false })),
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

function directory(networks: AdminNetwork[]): AdminNetworkDirectory {
  return { networks, discovered: [], discoveryUnavailable: false };
}

beforeEach(() => {
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
  api.adminNetworks
    .mockResolvedValueOnce(directory([active]))
    .mockResolvedValue(directory([]));
});

afterEach(() => vi.resetAllMocks());

async function deleteNetworkA() {
  const user = userEvent.setup();
  render(<AppProviders api={apis}><AdminScreen /></AppProviders>);
  const row = (await screen.findByText(NETWORK_A)).closest("article")!;
  await user.click(within(row).getByRole("button", { name: "删除网络" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("再次输入管理员密码"), "admin-password-example");
  await user.type(within(dialog).getByLabelText(`输入完整 Network ID ${NETWORK_A} 继续`), NETWORK_A);
  await user.click(within(dialog).getByRole("button", { name: "删除网络" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
}

describe("Admin registry: deleting a Network", () => {
  it("warns that notification config may remain when the backend could not purge it", async () => {
    api.deleteNetwork.mockResolvedValue({ notificationsMayRemain: true });

    await deleteNetworkA();

    expect(api.deleteNetwork).toHaveBeenCalledWith(NETWORK_A, {
      adminPassword: "admin-password-example",
      confirmation: NETWORK_A,
      revision: 4,
    });
    expect(await screen.findByText(
      `网络 ${NETWORK_A} 已删除，但未能清除其后端上的通知配置，后端可能仍会发送通知；重新添加并认领该网络时会清除这些配置。也可以在后端可用后调用 DELETE /v1/notifications/channels 清除。`,
    )).toBeInTheDocument();
  });

  it("shows no warning when the purge succeeded", async () => {
    api.deleteNetwork.mockResolvedValue({ notificationsMayRemain: false });

    await deleteNetworkA();

    expect(screen.queryByText(/通知配置/u)).not.toBeInTheDocument();
  });
});
