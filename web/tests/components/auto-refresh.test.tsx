import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { MockInstance } from "vitest";
import { MockApiClient, mockNetworkContext, setMockNetworkAuthenticated } from "@/api/mock-client";
import { ConsoleScreen } from "@/components/console-screen";
import { AppProviders } from "@/components/providers";

let visibility: DocumentVisibilityState = "visible";

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function renderConsole() {
  return render(
    <AppProviders>
      <ConsoleScreen networkId={mockNetworkContext.networkId} context={mockNetworkContext} />
    </AppProviders>,
  );
}

describe("member table auto-refresh", () => {
  let members: MockInstance<MockApiClient["members"]>;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => visibility === "hidden" });
    setMockNetworkAuthenticated(true);
    members = vi.spyOn(MockApiClient.prototype, "members");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setMockNetworkAuthenticated(false);
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hidden");
  });

  it("is on by default and refreshes every 15 seconds while visible", async () => {
    renderConsole();
    await advance(0);
    expect(members).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("switch", { name: /自动刷新/ })).toBeChecked();

    await advance(14_999);
    expect(members).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(members).toHaveBeenCalledTimes(2);
  });

  it("stops when switched off and refreshes at once when switched back on", async () => {
    renderConsole();
    await advance(0);
    const toggle = screen.getByRole("switch", { name: /自动刷新/ });

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    await advance(60_000);
    expect(members).toHaveBeenCalledTimes(1);

    fireEvent.click(toggle);
    await advance(0);
    expect(toggle).toBeChecked();
    expect(members).toHaveBeenCalledTimes(2);
    await advance(15_000);
    expect(members).toHaveBeenCalledTimes(3);
  });

  it("pauses while the page is hidden and refreshes once on return", async () => {
    renderConsole();
    await advance(0);

    setVisibility("hidden");
    await advance(60_000);
    expect(members).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    await advance(0);
    expect(members).toHaveBeenCalledTimes(2);
    await advance(15_000);
    expect(members).toHaveBeenCalledTimes(3);
  });

  it("does not refresh on return to the page while switched off", async () => {
    renderConsole();
    await advance(0);
    fireEvent.click(screen.getByRole("switch", { name: /自动刷新/ }));

    setVisibility("hidden");
    setVisibility("visible");
    await advance(60_000);
    expect(members).toHaveBeenCalledTimes(1);
  });

  it("keeps the sort, filter and the same table element across an automatic refresh", async () => {
    renderConsole();
    await advance(0);
    fireEvent.change(screen.getByRole("combobox", { name: "排序方式" }), { target: { value: "name" } });
    fireEvent.change(screen.getByRole("combobox", { name: "状态筛选" }), { target: { value: "all" } });
    const table = screen.getByRole("table");
    const before = within(table).getAllByRole("row").map((row) => row.textContent);

    await advance(15_000);
    expect(members).toHaveBeenCalledTimes(2);

    expect(screen.getByRole("table")).toBe(table);
    expect(screen.getByRole("combobox", { name: "排序方式" })).toHaveValue("name");
    expect(within(table).getAllByRole("row").map((row) => row.textContent)).toEqual(before);
  });
});
