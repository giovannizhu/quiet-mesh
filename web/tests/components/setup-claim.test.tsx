import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ClaimedSession, PortalApi } from "@/domain/types";
import { SetupScreen } from "@/components/setup-screen";
import { AppProviders } from "@/components/providers";

// Claiming a Network purges Notification channels an earlier claim left on its backend.
// When that purge cannot be confirmed the claim still succeeds, and the setup page tells the
// owner before moving on to the Network.

const NETWORK_A = "deadbeef00c0ffee";
const OWNER_PASSWORD = "owner-password-example";

const api = {
  inspectSetup: vi.fn(),
  claimSetup: vi.fn(),
};

const apis = { portal: () => api as unknown as PortalApi };

function claimed(notificationsMayRemain: boolean): ClaimedSession {
  return {
    authenticated: true,
    expiresAtMs: Date.now() + 60_000,
    context: {
      networkId: NETWORK_A,
      controllerNodeId: NETWORK_A.slice(0, 10),
      managedSubnet: "192.0.2.0/24",
      usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
    },
    notificationsMayRemain,
  };
}

const replace = vi.fn();

beforeEach(() => {
  window.history.replaceState(null, "", "/setup/#token=example-claim-token");
  vi.stubGlobal("location", { ...window.location, replace });
  api.inspectSetup.mockResolvedValue({
    purpose: "claim",
    maskedNetworkId: "************ffee",
    expiresAt: Date.now() + 60_000,
    preloaded: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

async function submitClaim() {
  const user = userEvent.setup();
  render(<AppProviders api={apis}><SetupScreen /></AppProviders>);
  await user.type(await screen.findByLabelText("新网络密码"), OWNER_PASSWORD);
  await user.type(screen.getByLabelText("确认新密码"), OWNER_PASSWORD);
  await user.click(screen.getByRole("button", { name: "认领并验证" }));
  return user;
}

describe("Setup page after a claim", () => {
  it("goes straight to the Network when the backend holds no leftover notification config", async () => {
    api.claimSetup.mockResolvedValue(claimed(false));

    await submitClaim();

    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(`/network/${NETWORK_A}`));
    expect(screen.queryByText(/通知配置/)).toBeNull();
  });

  it("warns that old notification config may remain, then lets the owner continue to the Network", async () => {
    api.claimSetup.mockResolvedValue(claimed(true));

    await submitClaim();

    expect(await screen.findByRole("alert")).toHaveTextContent("未能清除该网络在后端上残留的通知配置");
    expect(screen.getByRole("link", { name: "进入网络" })).toHaveAttribute("href", `/network/${NETWORK_A}`);
    expect(replace).not.toHaveBeenCalled();
  });
});
