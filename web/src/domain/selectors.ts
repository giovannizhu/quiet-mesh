import type { ConnectivityPeer, Member, MemberSnapshot, OnlineState } from "./types";

export type MemberStatusFilter = "all" | "online" | "offline" | "unknown" | "controller";

export function splitMembers(snapshot: MemberSnapshot | null): { pending: Member[]; authorized: Member[] } {
  const result = { pending: [] as Member[], authorized: [] as Member[] };
  for (const member of snapshot?.members ?? []) {
    (member.authorized ? result.authorized : result.pending).push(member);
  }
  return result;
}

export function filterMembers(members: readonly Member[], search: string, status: MemberStatusFilter): Member[] {
  const query = search.trim().toLocaleLowerCase();
  return members.filter((member) => {
    if (status === "online" && member.online !== true) return false;
    if (status === "offline" && member.online !== false) return false;
    if (status === "unknown" && member.online !== null) return false;
    if (status === "controller" && !member.controller) return false;
    if (!query) return true;
    return [member.name, member.nodeId, ...member.ipAssignments].some((value) =>
      value.toLocaleLowerCase().includes(query),
    );
  });
}

export function countOnlineStates(members: readonly Member[]): Record<"online" | "offline" | "unknown", number> {
  const counts = { online: 0, offline: 0, unknown: 0 };
  for (const member of members) counts[onlineKey(member.online)] += 1;
  return counts;
}

export type ConnectivityRatio = {
  online: number;
  direct: number;
  relayed: number;
  /** Whole percentages of `online`; null while no member is online. */
  directPercent: number | null;
  relayedPercent: number | null;
};

/** Direct vs Relayed across online member Peers only; offline Peers are not counted. */
export function connectivityRatio(peers: readonly ConnectivityPeer[]): ConnectivityRatio {
  const online = peers.filter((peer) => peer.online);
  const direct = online.filter((peer) => peer.pathType === "direct").length;
  const relayed = online.length - direct;
  if (online.length === 0) return { online: 0, direct, relayed, directPercent: null, relayedPercent: null };
  const directPercent = Math.round((direct / online.length) * 100);
  return { online: online.length, direct, relayed, directPercent, relayedPercent: 100 - directPercent };
}

function onlineKey(value: OnlineState): "online" | "offline" | "unknown" {
  return value === true ? "online" : value === false ? "offline" : "unknown";
}
