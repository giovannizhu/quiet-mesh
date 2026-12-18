import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemberList } from "@/components/member-list";
import { AppProviders } from "@/components/providers";
import type { Member, MemberStatusFilter } from "@/domain";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function member(overrides: Partial<Member> & Pick<Member, "nodeId">): Member {
  return {
    authorized: true,
    controller: false,
    protected: false,
    name: "",
    ipAssignments: [],
    clientVersion: null,
    creationTime: null,
    deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null },
    online: null,
    lastSeenMs: null,
    lastSeenAgoMs: null,
    latency: null,
    pathType: null,
    onlineSinceMs: null,
    ...overrides,
  };
}

const fleet: Member[] = [
  member({ nodeId: "aaaaaaaaa1", name: "Bravo", ipAssignments: ["192.0.2.30"], clientVersion: "1.14.0", online: true, lastSeenMs: NOW - 60_000, latency: 40, pathType: "relayed", onlineSinceMs: NOW - 2 * 3_600_000 }),
  member({ nodeId: "aaaaaaaaa2", name: "", ipAssignments: [], clientVersion: null, online: null, lastSeenMs: null, latency: null }),
  member({ nodeId: "aaaaaaaaa3", name: "alpha", ipAssignments: ["192.0.2.4"], clientVersion: "1.9.2", online: false, lastSeenMs: NOW - 3_600_000, latency: 5 }),
  member({ nodeId: "aaaaaaaaa4", name: "Charlie", ipAssignments: ["192.0.2.200"], clientVersion: "1.16.2", online: true, lastSeenMs: NOW - 5_000, latency: 12, pathType: "direct", onlineSinceMs: NOW - 600_000 }),
];

type ListProps = { members?: Member[]; search?: string; status?: MemberStatusFilter; telemetry?: boolean };

function renderList({ members = fleet, search = "", status = "all", telemetry = true }: ListProps = {}) {
  const element = (props: ListProps) => (
    <AppProviders>
      <MemberList
        members={props.members ?? members}
        search={props.search ?? search}
        status={props.status ?? status}
        onSearchChange={() => undefined}
        onStatusChange={() => undefined}
        onOpen={() => undefined}
        telemetry={props.telemetry ?? telemetry}
        nowMs={NOW}
      />
    </AppProviders>
  );
  const view = render(element({}));
  return { ...view, rerenderList: (props: ListProps) => view.rerender(element(props)) };
}

function tableOrder(): string[] {
  const table = screen.getByRole("table");
  return within(table).getAllByRole("row").slice(1).map((row) => within(row).getByText(/^[0-9a-f]{10}$/).textContent ?? "");
}

function cardOrder(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".member-card")].map((card) => within(card as HTMLElement).getByText(/^[0-9a-f]{10}$/).textContent ?? "");
}

describe("member table sorting", () => {
  it.each([
    ["latency", ["aaaaaaaaa3", "aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa2"], ["aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa3", "aaaaaaaaa2"]],
    ["name", ["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"], ["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa3", "aaaaaaaaa2"]],
    ["ip", ["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"], ["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa3", "aaaaaaaaa2"]],
    ["version", ["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"], ["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa3", "aaaaaaaaa2"]],
    ["lastSeen", ["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"], ["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa3", "aaaaaaaaa2"]],
    ["status", ["aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa3", "aaaaaaaaa2"], ["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"]],
    ["nodeId", ["aaaaaaaaa1", "aaaaaaaaa2", "aaaaaaaaa3", "aaaaaaaaa4"], ["aaaaaaaaa4", "aaaaaaaaa3", "aaaaaaaaa2", "aaaaaaaaa1"]],
    ["onlineSince", ["aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2", "aaaaaaaaa3"], ["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa2", "aaaaaaaaa3"]],
  ])("sorts by %s in both directions and keeps empty values last", async (key, ascending, descending) => {
    const { container } = renderList();

    fireEvent.change(screen.getByRole("combobox", { name: "排序方式" }), { target: { value: key } });
    expect(tableOrder()).toEqual(ascending);
    expect(cardOrder(container)).toEqual(ascending);

    fireEvent.click(screen.getByRole("button", { name: "当前升序，切换为降序" }));
    expect(tableOrder()).toEqual(descending);
    expect(cardOrder(container)).toEqual(descending);
  });

  it("sorts from a table header and reports the direction to assistive technology", async () => {
    renderList();
    const header = screen.getByRole("columnheader", { name: "IP 分配" });
    expect(header).toHaveAttribute("aria-sort", "none");

    fireEvent.click(within(header).getByRole("button"));
    expect(header).toHaveAttribute("aria-sort", "ascending");
    expect(tableOrder()).toEqual(["aaaaaaaaa3", "aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2"]);

    fireEvent.click(within(header).getByRole("button"));
    expect(header).toHaveAttribute("aria-sort", "descending");
    expect(tableOrder()).toEqual(["aaaaaaaaa4", "aaaaaaaaa1", "aaaaaaaaa3", "aaaaaaaaa2"]);
  });

  it("keeps the chosen sort and filter when a refreshed snapshot arrives", async () => {
    const { rerenderList } = renderList({ status: "online" });
    fireEvent.change(screen.getByRole("combobox", { name: "排序方式" }), { target: { value: "latency" } });
    fireEvent.click(screen.getByRole("button", { name: "当前升序，切换为降序" }));
    expect(tableOrder()).toEqual(["aaaaaaaaa1", "aaaaaaaaa4"]);

    const refreshed = fleet.map((item) => (item.nodeId === "aaaaaaaaa4" ? { ...item, latency: 90 } : item));
    rerenderList({ members: refreshed, status: "online" });

    expect(screen.getByRole("combobox", { name: "排序方式" })).toHaveValue("latency");
    expect(tableOrder()).toEqual(["aaaaaaaaa4", "aaaaaaaaa1"]);
  });
});

describe("member telemetry columns", () => {
  function row(nodeId: string): HTMLElement {
    return screen.getAllByRole("row").find((item) => within(item).queryByText(nodeId)) as HTMLElement;
  }

  it("shows when each online member came online and whether it is direct or relayed", () => {
    const { container } = renderList();

    expect(screen.getByRole("columnheader", { name: "上线于" })).toBeInTheDocument();
    expect(row("aaaaaaaaa1")).toHaveTextContent("2小时前");
    expect(row("aaaaaaaaa1")).toHaveTextContent("经 Root 中继");
    expect(row("aaaaaaaaa4")).toHaveTextContent("10分钟前");
    expect(row("aaaaaaaaa4")).toHaveTextContent("直连");
    // An offline member keeps its last-seen time and has no Online since.
    expect(row("aaaaaaaaa3")).toHaveTextContent("1小时前");
    expect(row("aaaaaaaaa3")).not.toHaveTextContent("直连");

    const card = [...container.querySelectorAll(".member-card")].find((item) => item.textContent?.includes("aaaaaaaaa4")) as HTMLElement;
    expect(within(card).getByText("上线于")).toBeInTheDocument();
    expect(card).toHaveTextContent("10分钟前");
    expect(card).toHaveTextContent("直连");
  });

  it("sorts by Online since from its header", () => {
    renderList();
    fireEvent.click(within(screen.getByRole("columnheader", { name: "上线于" })).getByRole("button"));
    expect(tableOrder()).toEqual(["aaaaaaaaa1", "aaaaaaaaa4", "aaaaaaaaa2", "aaaaaaaaa3"]);
  });

  it("hides Online since and Direct / Relayed when the backend does not offer member telemetry", () => {
    const { container } = renderList({ telemetry: false });

    expect(screen.queryByRole("columnheader", { name: "上线于" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("combobox", { name: "排序方式" })).queryByRole("option", { name: "上线于" })).not.toBeInTheDocument();
    expect(container).not.toHaveTextContent("直连");
    expect(container).not.toHaveTextContent("经 Root 中继");
    expect(container).not.toHaveTextContent("上线于");
  });
});

describe("member CSV export", () => {
  const exportFleet: Member[] = [
    member({ nodeId: "bbbbbbbbb1", name: 'Lab, "east"\nrack', ipAssignments: ["192.0.2.10", "192.0.2.11"], online: true, lastSeenMs: NOW - 60_000, latency: 7, clientVersion: "1.16.2", onlineSinceMs: NOW - 3_600_000, pathType: "direct", deviceInfo: { virtualMac: null, physicalIp: "198.51.100.77", os: null, architecture: null } }),
    member({ nodeId: "bbbbbbbbb2", name: '=HYPERLINK("x")', deviceInfo: { virtualMac: null, physicalIp: "203.0.113.9", os: null, architecture: null } }),
    member({ nodeId: "bbbbbbbbb3", name: "+cmd", ipAssignments: ["192.0.2.30"], online: false, clientVersion: "1.12.0" }),
    member({ nodeId: "bbbbbbbbb4", name: "-2+3", online: false }),
    member({ nodeId: "bbbbbbbbb5", name: "@admin" }),
    member({ nodeId: "ccccccccc5", name: "Hidden box", online: true }),
  ];

  let blobs: Blob[];
  let downloads: string[];

  beforeEach(() => {
    blobs = [];
    downloads = [];
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: (blob: Blob) => { blobs.push(blob); return "blob:quiet-mesh-test"; } });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: () => undefined });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  });

  afterEach(() => vi.restoreAllMocks());

  async function exportedCsv(): Promise<string> {
    expect(blobs).toHaveLength(1);
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blobs[0]);
    });
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes).replace(/^﻿/, "");
  }

  it("exports the filtered, sorted rows with escaped cells and no Physical IP", async () => {
    renderList({ members: exportFleet, search: "bbbbbbbbb" });
    fireEvent.change(screen.getByRole("combobox", { name: "排序方式" }), { target: { value: "nodeId" } });
    fireEvent.click(screen.getByRole("button", { name: "当前升序，切换为降序" }));

    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));

    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatch(/\.csv$/);
    const csv = await exportedCsv();
    expect(csv).toBe([
      "名称,Node ID,托管 IP,状态,已授权,最后在线,延迟 (ms),客户端版本,上线于",
      "'@admin,bbbbbbbbb5,,unknown,true,,,,",
      "'-2+3,bbbbbbbbb4,,offline,true,,,,",
      "'+cmd,bbbbbbbbb3,192.0.2.30,offline,true,,,1.12.0,",
      '"\'=HYPERLINK(""x"")",bbbbbbbbb2,,unknown,true,,,,',
      '"Lab, ""east""\nrack",bbbbbbbbb1,"192.0.2.10, 192.0.2.11",online,true,2026-01-15T11:59:00.000Z,7,1.16.2,2026-01-15T11:00:00.000Z',
      "",
    ].join("\r\n"));
    expect(csv).not.toContain("198.51.100.77");
    expect(csv).not.toContain("203.0.113.9");
  });

  it("uses English column headers when the interface is in English", async () => {
    window.localStorage.setItem("zt.quiet-mesh.locale.v1", "en");
    renderList({ members: exportFleet.slice(2, 3) });

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));

    expect((await exportedCsv()).split("\r\n")[0]).toBe("Name,Node ID,Managed IP,State,Authorized,Last seen,Latency (ms),Client version,Online since");
  });

  it("leaves Online since out of the export when the backend does not offer it", async () => {
    renderList({ members: exportFleet.slice(0, 1), telemetry: false });

    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));

    expect((await exportedCsv()).split("\r\n")[0]).toBe("名称,Node ID,托管 IP,状态,已授权,最后在线,延迟 (ms),客户端版本");
  });

  it("does not match members by Physical IP and never shows it in the list", () => {
    const { unmount } = renderList({ members: exportFleet, search: "198.51.100.77" });
    expect(screen.getByText("没有符合当前搜索和筛选条件的成员。")).toBeInTheDocument();
    unmount();

    const { container } = renderList({ members: exportFleet });
    expect(container).not.toHaveTextContent("198.51.100.77");
    expect(container).not.toHaveTextContent("203.0.113.9");
  });
});
