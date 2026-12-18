import { canPerformMemberAction, filterMembers, formatRelativeTime, splitMembers, validateManagedIp, validateMemberName } from "@/domain";
import type { Member, MemberSnapshot } from "@/domain";

const member = (overrides: Partial<Member> = {}): Member => ({
  nodeId: "a1b2c3d4e5", authorized: true, controller: false, protected: false, name: "设备", ipAssignments: ["192.0.2.20"],
  clientVersion: null, creationTime: null, deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null }, online: true, lastSeenMs: null, lastSeenAgoMs: null, latency: null, pathType: null, onlineSinceMs: null,
  ...overrides,
});

describe("domain policy", () => {
  it("validates names by UTF-8 byte length", () => {
    expect(validateMemberName(" 汉字 ")).toMatchObject({ valid: true, value: "汉字", byteLength: 6 });
    expect(validateMemberName("界".repeat(22)).valid).toBe(false);
    expect(validateMemberName("bad\nname").valid).toBe(false);
  });

  it("accepts every usable address in the managed subnet", () => {
    const range = { first: "192.0.2.1", last: "192.0.2.254" };
    expect(validateManagedIp("192.0.2.1", range)).toBe(true);
    expect(validateManagedIp("192.0.2.99", range)).toBe(true);
    expect(validateManagedIp("192.0.2.254", range)).toBe(true);
    expect(validateManagedIp("192.0.2.0", range)).toBe(false);
    expect(validateManagedIp("192.0.2.255", range)).toBe(false);
    expect(validateManagedIp("192.0.2.01", range)).toBe(false);
    expect(validateManagedIp("198.51.100.20", range)).toBe(false);

    const secondNetwork = { first: "192.168.44.10", last: "192.168.44.80" };
    expect(validateManagedIp("192.168.44.10", secondNetwork)).toBe(true);
    expect(validateManagedIp("192.168.44.80", secondNetwork)).toBe(true);
    expect(validateManagedIp("192.168.44.9", secondNetwork)).toBe(false);
  });

  it("enforces the protected-member permission matrix", () => {
    const protectedMember = member({ controller: true, protected: true, ipAssignments: ["192.0.2.87"] });
    expect(canPerformMemberAction(protectedMember, "approve")).toBe(true);
    expect(canPerformMemberAction(protectedMember, "rename")).toBe(true);
    expect(canPerformMemberAction(protectedMember, "delete")).toBe(false);
    expect(canPerformMemberAction(protectedMember, "clearIp")).toBe(false);
    expect(canPerformMemberAction(protectedMember, "setIp")).toBe(false);
  });

  it("splits and filters without reordering", () => {
    const pending = member({ nodeId: "1111111111", authorized: false, online: null, name: "Phone" });
    const offline = member({ nodeId: "2222222222", online: false, name: "Workstation" });
    const snapshot: MemberSnapshot = { observedAtMs: 1, onlineWindowMs: 2, peerTelemetry: { status: "ok" }, members: [pending, offline] };
    expect(splitMembers(snapshot)).toEqual({ pending: [pending], authorized: [offline] });
    expect(filterMembers(snapshot.members, "2222", "offline")).toEqual([offline]);
    expect(filterMembers(snapshot.members, "phone", "unknown")).toEqual([pending]);
    const controller = member({ nodeId: "deadbeef00", controller: true, protected: true });
    expect(filterMembers([offline, controller], "", "controller")).toEqual([controller]);
  });

  it("formats relative time in both supported locales", () => {
    expect(formatRelativeTime(0, 60_000, "en")).toContain("minute");
    expect(formatRelativeTime(0, 60_000, "zh-CN")).toContain("分钟");
    expect(formatRelativeTime(null)).toBeNull();
  });
});
