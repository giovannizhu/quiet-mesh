import type { Member } from "./types";

export const memberSortKeys = ["name", "nodeId", "ip", "status", "lastSeen", "latency", "version", "onlineSince"] as const;

export type MemberSortKey = (typeof memberSortKeys)[number];
export type SortDirection = "asc" | "desc";
export type MemberSort = { key: MemberSortKey; direction: SortDirection } | null;

type SortValue = string | number | null;

function ipv4Key(address: string): string | null {
  const octets = address.split(".");
  if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet))) return null;
  return octets.map((octet) => octet.padStart(3, "0")).join(".");
}

function ipKey(addresses: readonly string[]): string | null {
  const first = addresses[0];
  if (!first) return null;
  // IPv4 addresses compare numerically and sort ahead of IPv6 addresses.
  const v4 = ipv4Key(first);
  return v4 === null ? `6:${first.toLowerCase()}` : `4:${v4}`;
}

function sortValue(member: Member, key: MemberSortKey): SortValue {
  switch (key) {
    case "name": return member.name.trim() || null;
    case "nodeId": return member.nodeId;
    case "ip": return ipKey(member.ipAssignments);
    case "status": return member.online === true ? 0 : member.online === false ? 1 : null;
    case "lastSeen": return member.lastSeenMs;
    case "latency": return member.latency;
    case "version": return member.clientVersion?.trim() || null;
    case "onlineSince": return member.onlineSinceMs;
  }
}

/** Sorts members by one column; empty values always sort last and ties fall back to Node ID. */
export function sortMembers(members: readonly Member[], sort: MemberSort, locale: string): Member[] {
  if (!sort) return [...members];
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const sign = sort.direction === "asc" ? 1 : -1;
  const compare = (a: SortValue, b: SortValue): number =>
    typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));

  return members
    .map((member) => ({ member, value: sortValue(member, sort.key) }))
    .sort((left, right) => {
      if (left.value === null || right.value === null) {
        if (left.value !== right.value) return left.value === null ? 1 : -1;
      } else {
        const order = compare(left.value, right.value);
        if (order !== 0) return order * sign;
      }
      return left.member.nodeId < right.member.nodeId ? -1 : left.member.nodeId > right.member.nodeId ? 1 : 0;
    })
    .map(({ member }) => member);
}
