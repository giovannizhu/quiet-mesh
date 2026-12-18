import { render, screen, waitFor } from "@testing-library/react";
import { MockApiClient, mockNetworkContext } from "@/api/mock-client";
import { NetworkSettingsDialog } from "@/components/network-settings-dialog";
import { AppProviders } from "@/components/providers";
import type { DeploymentInfo, PortalApi } from "@/domain/types";

// ADR-0003: the Docker deployment talks to its own Controller, so there is no BFF bearer to rotate.

function renderSettings(deployment: DeploymentInfo["deployment"]) {
  const deploymentInfo = vi.fn(async (): Promise<DeploymentInfo> => ({ deployment, publicDirectory: false, insecureHttp: false }));
  const portal = { deploymentInfo } as unknown as PortalApi;
  render(
    <AppProviders api={{ portal: () => portal }}>
      <NetworkSettingsDialog api={new MockApiClient("default", mockNetworkContext.networkId)} onClose={() => undefined} />
    </AppProviders>,
  );
  return deploymentInfo;
}

describe("network settings", () => {
  it("offers to rotate the BFF bearer on Cloudflare", async () => {
    const deploymentInfo = renderSettings("cloudflare");
    await waitFor(() => expect(deploymentInfo).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "轮换 BFF bearer" })).toBeInTheDocument();
    expect(screen.getByText("修改 owner 密码或轮换当前 BFF 的 bearer。现有凭据不会显示。")).toBeInTheDocument();
  });

  it("only changes the owner password in the Docker deployment", async () => {
    renderSettings("docker");
    expect(await screen.findByText("修改 owner 密码。现有凭据不会显示。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "轮换 BFF bearer" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "修改网络密码" })).toBeInTheDocument();
  });
});
