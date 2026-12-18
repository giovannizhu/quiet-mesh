import type { Member } from "./types";

/** Localized column headers, in export order. Physical IP is deliberately not a column. */
export type MemberCsvHeaders = readonly [
  name: string,
  nodeId: string,
  managedIp: string,
  state: string,
  authorized: string,
  lastSeen: string,
  latency: string,
  clientVersion: string,
];

const FORMULA_PREFIX = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

function cell(value: string): string {
  // Spreadsheet apps evaluate cells starting with = + - @ as formulas; a leading apostrophe keeps them literal text.
  const safe = FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function state(member: Member): string {
  return member.online === true ? "online" : member.online === false ? "offline" : "unknown";
}

function timestamp(ms: number | null): string {
  return ms === null ? "" : new Date(ms).toISOString();
}

function row(member: Member, onlineSince: boolean): string[] {
  return [
    member.name,
    member.nodeId,
    member.ipAssignments.join(", "),
    state(member),
    String(member.authorized),
    timestamp(member.lastSeenMs),
    member.latency === null ? "" : String(member.latency),
    member.clientVersion ?? "",
    ...(onlineSince ? [timestamp(member.onlineSinceMs)] : []),
  ];
}

/**
 * RFC 4180 CSV (CRLF line endings) of the given members, in the given order. An
 * Online since column is appended only when its header is given (the backend offers it).
 */
export function membersToCsv(members: readonly Member[], headers: MemberCsvHeaders, onlineSinceHeader?: string): string {
  const onlineSince = onlineSinceHeader !== undefined;
  const headerRow = onlineSince ? [...headers, onlineSinceHeader] : [...headers];
  return [headerRow, ...members.map((member) => row(member, onlineSince))].map((fields) => fields.map(cell).join(",")).join("\r\n") + "\r\n";
}
