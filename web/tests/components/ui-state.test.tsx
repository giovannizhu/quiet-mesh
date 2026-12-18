import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HeaderControls } from "@/components/header-controls";
import { MemberStatus } from "@/components/member-status";
import { Modal } from "@/components/modal";
import { AppProviders } from "@/components/providers";
import type { Member } from "@/domain";

function member(online: true | false | null): Member {
  return {
    nodeId: "a1b2c3d4e5",
    authorized: true,
    controller: false,
    protected: false,
    name: "Test node",
    ipAssignments: [],
    clientVersion: null,
    creationTime: null,
    deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null },
    online,
    lastSeenMs: null,
    lastSeenAgoMs: null,
    latency: null,
    pathType: null,
    onlineSinceMs: null,
  };
}

describe("localized interface state", () => {
  it.each([
    [true, "在线"],
    [false, "离线"],
    [null, "状态未知"],
  ] as const)("renders the %s member state without collapsing the tri-state contract", (online, label) => {
    render(<AppProviders><MemberStatus member={member(online)} /></AppProviders>);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("persists language and theme choices", async () => {
    const user = userEvent.setup();
    render(<AppProviders><HeaderControls /></AppProviders>);

    await user.click(screen.getByRole("button", { name: "Switch to English" }));
    expect(await screen.findByRole("button", { name: "切换到简体中文" })).toBeInTheDocument();
    expect(window.localStorage.getItem("zt.quiet-mesh.locale.v1")).toBe("en");

    await user.selectOptions(screen.getByRole("combobox", { name: "Change theme" }), "dark");
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(window.localStorage.getItem("zt.quiet-mesh.theme.v1")).toBe("dark");
  });

  it("keeps a dialog mounted for the 150ms close token", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    try {
      render(
        <AppProviders>
          <Modal onClose={onClose} title="Test dialog">
            <p>Dialog content</p>
          </Modal>
        </AppProviders>,
      );

      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(screen.getByRole("dialog").parentElement).toHaveAttribute("data-closing", "true");
      expect(onClose).not.toHaveBeenCalled();

      act(() => vi.advanceTimersByTime(150));
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a dialog immediately when reduced motion is requested", () => {
    const originalMatchMedia = window.matchMedia;
    const onClose = vi.fn();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string): MediaQueryList => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      }),
    });
    try {
      render(
        <AppProviders>
          <Modal onClose={onClose} title="Test dialog">
            <p>Dialog content</p>
          </Modal>
        </AppProviders>,
      );

      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});
