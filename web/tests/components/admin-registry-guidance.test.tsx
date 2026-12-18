import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AdminNetwork, AdminNetworkDirectory, DeploymentInfo, PortalApi } from "@/domain/types";
import { AdminScreen } from "@/components/admin-screen";
import { AppProviders } from "@/components/providers";

// An Admin who finds nothing to manage in the Registry is told why and pointed at the
// Controller setup guide: the Docker deployment tells a Controller with no Network apart
// from one that cannot be read; the Cloudflare deployment links its empty state to the guide.

const GUIDE = "https://github.com/giovannizhu/quiet-mesh/blob/main/docs/controller-setup.md";
const TROUBLESHOOTING = `${GUIDE}#troubleshooting`;
const CREATE_COMMAND = "docker compose exec quiet-mesh node /app/server.mjs create-network --name <name> --subnet <ipv4-subnet>";
const NETWORK_A = "deadbeef00c0ffee";

const api = {
  adminSession: vi.fn(),
  adminNetworks: vi.fn(),
  deploymentInfo: vi.fn(),
};

const apis = { portal: () => api as unknown as PortalApi };

const registered: AdminNetwork = {
  networkId: NETWORK_A,
  publicRef: "ExampleRef0123456789ab",
  maskedNetworkId: "************ffee",
  status: "active",
  privateLabel: null,
  configured: true,
  verified: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  activeGrant: null,
};

function deployment(kind: DeploymentInfo["deployment"]): DeploymentInfo {
  return { deployment: kind, publicDirectory: false, insecureHttp: false };
}

function directory(value: Partial<AdminNetworkDirectory>): AdminNetworkDirectory {
  return { networks: [], discovered: [], discoveryUnavailable: false, ...value };
}

function renderRegistry() {
  render(<AppProviders api={apis}><AdminScreen /></AppProviders>);
}

beforeEach(() => {
  api.adminSession.mockResolvedValue({ authenticated: true, expiresAtMs: null, context: null });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Admin Registry guidance: Docker deployment", () => {
  beforeEach(() => {
    api.deploymentInfo.mockResolvedValue(deployment("docker"));
  });

  it("tells the Admin the Controller hosts no Network yet and shows the command to create one", async () => {
    api.adminNetworks.mockResolvedValue(directory({}));
    renderRegistry();

    expect(await screen.findByText("控制器上还没有网络。在控制器主机上运行以下命令创建一个：")).toBeInTheDocument();
    expect(screen.getByText(CREATE_COMMAND).tagName).toBe("CODE");
    expect(screen.getByRole("button", { name: "复制命令" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看控制器设置指南" })).toHaveAttribute("href", GUIDE);
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
  });

  it("copies the create command", async () => {
    const user = userEvent.setup();
    api.adminNetworks.mockResolvedValue(directory({}));
    renderRegistry();

    await user.click(await screen.findByRole("button", { name: "复制命令" }));

    expect(await navigator.clipboard.readText()).toBe(CREATE_COMMAND);
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("links the unreadable-Controller notice to the guide's troubleshooting", async () => {
    api.adminNetworks.mockResolvedValue(directory({ discoveryUnavailable: true }));
    renderRegistry();

    const notice = (await screen.findByText("暂时无法读取控制器上的网络，已注册的网络不受影响。")).closest("[role=status]")!;
    expect(within(notice as HTMLElement).getByRole("link", { name: "排查控制器问题" })).toHaveAttribute("href", TROUBLESHOOTING);
    expect(screen.queryByText(CREATE_COMMAND)).not.toBeInTheDocument();
  });

  it("lets the unreadable-Controller notice be the whole message when nothing is registered", async () => {
    api.adminNetworks.mockResolvedValue(directory({ discoveryUnavailable: true }));
    renderRegistry();

    await screen.findByText("暂时无法读取控制器上的网络，已注册的网络不受影响。");
    await waitFor(() => expect(document.querySelector(".admin-registry")).toHaveAttribute("aria-busy", "false"));
    await waitFor(() => expect(api.deploymentInfo).toHaveBeenCalled());
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
    expect(screen.queryByText("控制器上还没有网络。在控制器主机上运行以下命令创建一个：")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看控制器设置指南" })).not.toBeInTheDocument();
  });

  it("keeps the registered Networks under the unreadable-Controller notice", async () => {
    api.adminNetworks.mockResolvedValue(directory({ networks: [registered], discoveryUnavailable: true }));
    renderRegistry();

    expect(await screen.findByText(NETWORK_A)).toBeInTheDocument();
    expect(screen.getByText("暂时无法读取控制器上的网络，已注册的网络不受影响。")).toBeInTheDocument();
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
  });

  it("does not show another deployment's empty state before the deployment is known", async () => {
    let answer: (info: DeploymentInfo) => void = () => {};
    api.deploymentInfo.mockReturnValue(new Promise<DeploymentInfo>((resolve) => { answer = resolve; }));
    api.adminNetworks.mockResolvedValue(directory({}));
    renderRegistry();

    await waitFor(() => expect(api.adminNetworks).toHaveBeenCalled());
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
    answer(deployment("docker"));

    expect(await screen.findByText(CREATE_COMMAND)).toBeInTheDocument();
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
  });
});

describe("Admin Registry guidance: a Registry with Networks", () => {
  it.each(["docker", "cloudflare"] as const)("shows none of the guidance on the %s deployment", async (kind) => {
    api.deploymentInfo.mockResolvedValue(deployment(kind));
    api.adminNetworks.mockResolvedValue(directory({ networks: [registered] }));
    renderRegistry();

    expect(await screen.findByText(NETWORK_A)).toBeInTheDocument();
    await waitFor(() => expect(api.deploymentInfo).toHaveBeenCalled());
    expect(screen.queryByText(CREATE_COMMAND)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看控制器设置指南" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "排查控制器问题" })).not.toBeInTheDocument();
    expect(screen.queryByText("还没有注册任何网络。")).not.toBeInTheDocument();
  });
});

describe("Admin Registry guidance: Cloudflare deployment", () => {
  beforeEach(() => {
    api.deploymentInfo.mockResolvedValue(deployment("cloudflare"));
  });

  it("keeps the empty Registry message and links it to the guide", async () => {
    api.adminNetworks.mockResolvedValue(directory({}));
    renderRegistry();

    expect(await screen.findByText("还没有注册任何网络。")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "查看控制器设置指南" })).toHaveAttribute("href", GUIDE);
    expect(screen.queryByText(CREATE_COMMAND)).not.toBeInTheDocument();
  });
});
