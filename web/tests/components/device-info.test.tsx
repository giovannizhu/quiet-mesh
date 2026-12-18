import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockApiClient } from "@/api/mock-client";
import { MemberDrawer } from "@/components/member-drawer";
import { AppProviders } from "@/components/providers";
import type { DeviceInfo, Member } from "@/domain";

function member(deviceInfo: DeviceInfo): Member {
  return {
    nodeId: "a1b2c3d4e5",
    authorized: true,
    controller: false,
    protected: false,
    name: "Test node",
    ipAssignments: ["192.0.2.20"],
    clientVersion: "1.16.2",
    creationTime: null,
    deviceInfo,
    online: true,
    lastSeenMs: null,
    lastSeenAgoMs: null,
    latency: null,
    pathType: null,
    onlineSinceMs: null,
  };
}

function renderDrawer(deviceInfo: DeviceInfo) {
  render(
    <AppProviders>
      <MemberDrawer
        api={new MockApiClient()}
        member={member(deviceInfo)}
        usableIpRange={{ first: "192.0.2.1", last: "192.0.2.254" }}
        nowMs={Date.now()}
        busy={false}
        writesEnabled
        telemetry
        audit={false}
        onClose={() => undefined}
        onUpdate={async () => undefined}
        onAuthorize={async () => undefined}
        onDeauthorize={async () => undefined}
        onDelete={async () => undefined}
      />
    </AppProviders>,
  );
  return screen.getByRole("dialog", { name: "Test node" });
}

describe("secondary device information in the member drawer", () => {
  it("stays collapsed and renders only available values", async () => {
    const user = userEvent.setup();
    const drawer = renderDrawer({ virtualMac: null, physicalIp: "198.51.100.24", os: null, architecture: "x86_64" });

    const summary = within(drawer).getByText("诊断信息");
    const disclosure = summary.closest("details");
    expect(disclosure).not.toHaveAttribute("open");

    await user.click(summary);
    expect(disclosure).toHaveAttribute("open");
    expect(within(drawer).getByText("物理 IP")).toBeInTheDocument();
    expect(within(drawer).getByText("架构")).toBeInTheDocument();
    expect(within(drawer).queryByText("MAC 地址")).not.toBeInTheDocument();
    expect(within(drawer).queryByText("操作系统")).not.toBeInTheDocument();
    expect(disclosure?.querySelector("dl")).toBeInTheDocument();
  });

  it("uses one quiet empty state when every value is null", async () => {
    const user = userEvent.setup();
    const drawer = renderDrawer({ virtualMac: null, physicalIp: null, os: null, architecture: null });

    const summary = within(drawer).getByText("诊断信息");
    await user.click(summary);
    const disclosure = summary.closest("details");
    expect(within(drawer).getByText("暂无额外设备信息。")).toBeInTheDocument();
    expect(disclosure?.querySelector("dl")).not.toBeInTheDocument();
    expect(disclosure?.querySelectorAll("dt")).toHaveLength(0);
  });
});
