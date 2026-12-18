import type { IpRange, Member, MemberPatch } from "./types";
import { validateManagedIp, validateMemberName } from "./validation";

/** What the rename / fixed-IP form holds, as typed. */
export type MemberDraft = { name: string; ip: string };

export type MemberDraftErrors = {
  name: "nameTooLong" | "nameControl" | null;
  ip: "ipInvalid" | null;
};

export type MemberDraftReading = {
  /** Only the fields that differ from the Member; an emptied IP clears it. */
  patch: MemberPatch;
  changed: boolean;
  valid: boolean;
  errors: MemberDraftErrors;
};

export function memberDraft(member: Member): MemberDraft {
  return { name: member.name, ip: member.ipAssignments[0] ?? "" };
}

/** Reads a draft against its Member. The Protected member's managed IP is never patched or checked. */
export function readMemberDraft(member: Member, draft: MemberDraft, range: IpRange): MemberDraftReading {
  const name = validateMemberName(draft.name);
  const ip = draft.ip.trim();
  const ipEditable = !member.protected;
  const errors: MemberDraftErrors = {
    name: name.valid ? null : name.byteLength > 64 ? "nameTooLong" : "nameControl",
    ip: ipEditable && draft.ip.length > 0 && !validateManagedIp(draft.ip, range) ? "ipInvalid" : null,
  };
  const patch: MemberPatch = {};
  if (draft.name.trim() !== member.name) patch.name = draft.name;
  if (ipEditable && ip !== (member.ipAssignments[0] ?? "")) patch.ip = ip || null;
  return {
    patch,
    changed: Object.keys(patch).length > 0,
    valid: errors.name === null && errors.ip === null,
    errors,
  };
}
