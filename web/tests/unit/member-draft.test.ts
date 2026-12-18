import { memberDraft, readMemberDraft, type Member } from "@/domain";

const range = { first: "192.0.2.1", last: "192.0.2.254" };

const member = (overrides: Partial<Member> = {}): Member => ({
  nodeId: "a1b2c3d4e5", authorized: false, controller: false, protected: false, name: "laptop", ipAssignments: ["192.0.2.20"],
  clientVersion: null, creationTime: null, deviceInfo: { virtualMac: null, physicalIp: null, os: null, architecture: null },
  online: null, lastSeenMs: null, lastSeenAgoMs: null, latency: null, pathType: null, onlineSinceMs: null,
  ...overrides,
});

describe("member draft", () => {
  it("starts from the Member's name and first managed IP", () => {
    expect(memberDraft(member())).toEqual({ name: "laptop", ip: "192.0.2.20" });
    expect(memberDraft(member({ name: "", ipAssignments: [] }))).toEqual({ name: "", ip: "" });
  });

  it("is unchanged and valid while nothing was edited", () => {
    const subject = member();
    expect(readMemberDraft(subject, memberDraft(subject), range)).toEqual({
      patch: {}, changed: false, valid: true, errors: { name: null, ip: null },
    });
  });

  it("patches only the fields that differ, ignoring surrounding spaces", () => {
    const subject = member();
    expect(readMemberDraft(subject, { name: " laptop ", ip: " 192.0.2.20 " }, range).changed).toBe(false);
    expect(readMemberDraft(subject, { name: "desk", ip: "192.0.2.20" }, range).patch).toEqual({ name: "desk" });
    expect(readMemberDraft(subject, { name: "laptop", ip: " 192.0.2.30 " }, range).patch).toEqual({ ip: "192.0.2.30" });
  });

  it("clears the managed IP when the field is emptied", () => {
    expect(readMemberDraft(member(), { name: "laptop", ip: "" }, range)).toMatchObject({ patch: { ip: null }, changed: true, valid: true });
  });

  it("names why a name is refused", () => {
    expect(readMemberDraft(member(), { name: "界".repeat(22), ip: "192.0.2.20" }, range))
      .toMatchObject({ valid: false, errors: { name: "nameTooLong", ip: null } });
    expect(readMemberDraft(member(), { name: "bad\nname", ip: "192.0.2.20" }, range))
      .toMatchObject({ valid: false, errors: { name: "nameControl" } });
  });

  it("refuses a managed IP outside the usable range", () => {
    expect(readMemberDraft(member(), { name: "laptop", ip: "198.51.100.20" }, range))
      .toMatchObject({ valid: false, errors: { name: null, ip: "ipInvalid" } });
    expect(readMemberDraft(member(), { name: "laptop", ip: "192.0.2.255" }, range).valid).toBe(false);
  });

  it("never touches the Protected member's managed IP", () => {
    const controller = member({ controller: true, protected: true, ipAssignments: ["192.0.2.87"] });
    const reading = readMemberDraft(controller, { name: "controller", ip: "not an ip" }, range);
    expect(reading).toEqual({ patch: { name: "controller" }, changed: true, valid: true, errors: { name: null, ip: null } });
  });
});
