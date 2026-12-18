"use client";

import { useState, type MouseEvent, type Ref } from "react";
import { Download, NavArrowDown, NavArrowRight, Search, ShieldCheck, SortDown, SortUp } from "iconoir-react";
import {
  filterMembers,
  formatRelativeTime,
  membersToCsv,
  memberSortKeys,
  sortMembers,
  type Member,
  type MemberSort,
  type MemberSortKey,
  type MemberStatusFilter,
} from "@/domain";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { Button, StatusBadge } from "./ui";
import { MemberStatus } from "./member-status";

type MemberListProps = {
  members: Member[];
  search: string;
  status: MemberStatusFilter;
  onSearchChange: (value: string) => void;
  onStatusChange: (value: MemberStatusFilter) => void;
  /** Opens the member detail drawer. */
  onOpen: (member: Member) => void;
  nowMs: number;
  /** The backend offers `memberTelemetry`: show Online since and Direct / Relayed. */
  telemetry?: boolean;
  /** Optional ref for focusing the search input from keyboard shortcuts. */
  searchInputRef?: Ref<HTMLInputElement>;
};

const sortLabels: Record<MemberSortKey, MessageKey> = {
  name: "members.name",
  nodeId: "members.nodeId",
  ip: "members.ip",
  status: "members.status",
  lastSeen: "members.seen",
  latency: "members.latency",
  version: "members.version",
  onlineSince: "members.onlineSince",
};

function SortableHeader({ label, sortKey, sort, onSort }: { label: string; sortKey: MemberSortKey; sort: MemberSort; onSort: (key: MemberSortKey) => void }) {
  const active = sort?.key === sortKey;
  const direction = active ? (sort.direction === "asc" ? "ascending" : "descending") : "none";
  return (
    <th scope="col" aria-sort={direction}>
      <button type="button" className="sort-header" onClick={() => onSort(sortKey)}>
        {label}
        {active ? (sort.direction === "asc" ? <SortUp width={14} height={14} aria-hidden="true" /> : <SortDown width={14} height={14} aria-hidden="true" />) : null}
      </button>
    </th>
  );
}

function downloadCsv(content: string): void {
  // The BOM lets spreadsheet apps detect UTF-8 so Chinese names survive.
  const url = URL.createObjectURL(new Blob(["\uFEFF", content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `quiet-mesh-members-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The member's name doubles as the way into its detail drawer. */
export function MemberHeading({ member, onOpen }: { member: Member; onOpen: (member: Member) => void }) {
  const { t } = useI18n();
  const displayName = member.name || (member.controller ? t("members.controller") : t("members.unnamed"));
  return (
    <div className="member-identity">
      <div className="identifier">
        <p className="member-name">
          <button type="button" className="member-link" onClick={() => onOpen(member)} title={displayName}>{displayName}</button>
        </p>
        <p className="member-secondary mono">{member.nodeId}</p>
      </div>
    </div>
  );
}

function OnlineSince({ member, nowMs }: { member: Member; nowMs: number }) {
  const { locale, t } = useI18n();
  const since = member.online === true ? formatRelativeTime(member.onlineSinceMs, nowMs, locale) : null;
  return (
    <>
      <span>{since ?? "—"}</span>
      {member.pathType ? <p className="member-secondary">{t(member.pathType === "direct" ? "members.direct" : "members.relayed")}</p> : null}
    </>
  );
}

function Assignment({ member }: { member: Member }) {
  const { t } = useI18n();
  return member.ipAssignments.length > 0 ? (
    <span className="mono identifier">{member.ipAssignments.join(", ")}</span>
  ) : (
    <span className="member-secondary">{t("members.noIp")}</span>
  );
}

export function MemberList({
  members,
  search,
  status,
  onSearchChange,
  onStatusChange,
  onOpen,
  nowMs,
  telemetry = false,
  searchInputRef,
}: MemberListProps) {
  const { locale, t } = useI18n();
  const [sort, setSort] = useState<MemberSort>(null);
  const filtered = sortMembers(filterMembers(members, search, status), sort, locale);
  const sortBy = (key: MemberSortKey) =>
    setSort((current) => (current?.key === key ? { key, direction: current.direction === "asc" ? "desc" : "asc" } : { key, direction: "asc" }));
  const exportCsv = () => downloadCsv(membersToCsv(filtered, [
    t("csv.name"),
    t("csv.nodeId"),
    t("csv.managedIp"),
    t("csv.state"),
    t("csv.authorized"),
    t("csv.lastSeen"),
    t("csv.latency"),
    t("csv.clientVersion"),
  ], telemetry ? t("csv.onlineSince") : undefined));
  const sortKeys = memberSortKeys.filter((key) => telemetry || key !== "onlineSince");
  const toggleDirection = () => setSort((current) => (current ? { ...current, direction: current.direction === "asc" ? "desc" : "asc" } : current));
  const hasFilter = search.trim().length > 0 || status !== "all";
  const clearFilters = () => {
    onSearchChange("");
    onStatusChange("all");
  };
  const onRowClick = (event: MouseEvent<HTMLTableRowElement>, member: Member) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, select, textarea, [role='button']")) return;
    if (window.getSelection()?.toString()) return;
    onOpen(member);
  };

  return (
    <section className="members-section" aria-labelledby="members-heading">
      <div className="section-heading">
        <div>
          <h2 className="section-title" id="members-heading">{t("members.title")}</h2>
          <p className="section-count">{t(members.length === 1 ? "members.countOne" : "members.count", { count: members.length })}</p>
        </div>
        <Button variant="secondary" onClick={exportCsv} disabled={filtered.length === 0}>
          <Download width={16} height={16} aria-hidden="true" /><span>{t("members.export")}</span>
        </Button>
      </div>

      <div className="toolbar">
        <label className="input-wrap">
          <span className="sr-only">{t("members.search")}</span>
          <Search className="input-icon" width={16} height={16} aria-hidden="true" />
          <input
            ref={searchInputRef}
            id="member-search-input"
            className="input input-with-icon"
            type="search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t("members.search")}
            autoComplete="off"
          />
        </label>
        <label className="select-wrap">
          <span className="sr-only">{t("members.filter")}</span>
          <select
            className="select"
            value={status}
            onChange={(event) => onStatusChange(event.target.value as MemberStatusFilter)}
            aria-label={t("members.filter")}
          >
            <option value="all">{t("members.filterAll")}</option>
            <option value="online">{t("members.filterOnline")}</option>
            <option value="offline">{t("members.filterOffline")}</option>
            <option value="unknown">{t("members.filterUnknown")}</option>
            <option value="controller">{t("members.controller")}</option>
          </select>
          <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
        </label>
        <div className="sort-control">
          <label className="select-wrap">
            <span className="sr-only">{t("members.sort")}</span>
            <select
              className="select"
              value={sort?.key ?? ""}
              onChange={(event) => setSort(event.target.value ? { key: event.target.value as MemberSortKey, direction: "asc" } : null)}
              aria-label={t("members.sort")}
            >
              <option value="">{t("members.sortDefault")}</option>
              {sortKeys.map((key) => <option key={key} value={key}>{t(sortLabels[key])}</option>)}
            </select>
            <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
          </label>
          <Button
            iconOnly
            variant="secondary"
            onClick={toggleDirection}
            disabled={sort === null}
            aria-label={t(sort?.direction === "desc" ? "members.sortDescending" : "members.sortAscending")}
            title={t(sort?.direction === "desc" ? "members.sortDescending" : "members.sortAscending")}
          >
            {sort?.direction === "desc" ? <SortDown width={17} height={17} aria-hidden="true" /> : <SortUp width={17} height={17} aria-hidden="true" />}
          </Button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="table-frame table-empty">
          <p className="quiet-empty">{hasFilter ? t("members.noResults") : t("members.empty")}</p>
          {hasFilter ? (
            <div className="empty-actions">
              <Button variant="secondary" onClick={clearFilters}>{t("common.clearFilters")}</Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="table-frame">
          <div className="members-table-wrap">
            <table className="members-table">
              <caption className="sr-only">{t(filtered.length === 1 ? "members.countOne" : "members.count", { count: filtered.length })}</caption>
              <colgroup>
                {(telemetry ? ["auto", "16%", "12%", "15%", "15%", "15%"] : ["auto", "19%", "15%", "19%", "17%"])
                  .map((width, index) => <col key={index} style={{ width }} />)}
                <col className="members-col-chevron" />
              </colgroup>
              <thead>
                <tr>
                  <SortableHeader label={t("members.identity")} sortKey="name" sort={sort} onSort={sortBy} />
                  <SortableHeader label={t("members.ip")} sortKey="ip" sort={sort} onSort={sortBy} />
                  <SortableHeader label={t("members.version")} sortKey="version" sort={sort} onSort={sortBy} />
                  <SortableHeader label={t("members.seen")} sortKey="lastSeen" sort={sort} onSort={sortBy} />
                  {telemetry ? <SortableHeader label={t("members.onlineSince")} sortKey="onlineSince" sort={sort} onSort={sortBy} /> : null}
                  <SortableHeader label={t("members.status")} sortKey="status" sort={sort} onSort={sortBy} />
                  <th scope="col" className="members-col-chevron"><span className="sr-only">{t("drawer.open")}</span></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((member) => (
                  <tr key={member.nodeId} className="member-row" onClick={(event) => onRowClick(event, member)}>
                    <td><MemberHeading member={member} onOpen={onOpen} /></td>
                    <td><Assignment member={member} /></td>
                    <td><span className="mono">{member.clientVersion ?? "—"}</span></td>
                    <td>
                      <span>{formatRelativeTime(member.lastSeenMs, nowMs, locale) ?? t("members.neverSeen")}</span>
                      {member.latency !== null ? <p className="member-secondary">{member.latency} ms</p> : null}
                    </td>
                    {telemetry ? <td><OnlineSince member={member} nowMs={nowMs} /></td> : null}
                    <td>
                      <div className="status-line" style={{ gap: 6, flexWrap: "wrap" }}>
                        <MemberStatus member={member} />
                        {member.controller ? <StatusBadge tone="protected"><ShieldCheck width={13} height={13} aria-hidden="true" />{t("members.controller")}</StatusBadge> : null}
                      </div>
                    </td>
                    <td className="member-row-chevron" aria-hidden="true">
                      <NavArrowRight width={16} height={16} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="member-cards">
            {filtered.map((member) => (
              <article className="member-card" key={member.nodeId}>
                <div className="member-card-head">
                  <MemberHeading member={member} onOpen={onOpen} />
                  <div className="member-card-state">
                    <MemberStatus member={member} />
                    {member.controller ? <StatusBadge tone="protected"><ShieldCheck width={13} height={13} aria-hidden="true" />{t("members.controller")}</StatusBadge> : null}
                  </div>
                  <Button
                    iconOnly
                    variant="quiet"
                    className="member-card-open"
                    onClick={() => onOpen(member)}
                    aria-label={`${t("drawer.open")}: ${member.name || member.nodeId}`}
                    title={t("drawer.open")}
                  >
                    <NavArrowRight width={18} height={18} aria-hidden="true" />
                  </Button>
                </div>
                <div className="member-card-grid">
                  <div><span className="detail-label">{t("members.ip")}</span><Assignment member={member} /></div>
                  <div><span className="detail-label">{t("members.version")}</span><span className="mono">{member.clientVersion ?? "—"}</span></div>
                  <div>
                    <span className="detail-label">{t("members.seen")}</span>
                    <span>{formatRelativeTime(member.lastSeenMs, nowMs, locale) ?? t("members.neverSeen")}</span>
                    {member.latency !== null ? <p className="member-secondary">{member.latency} ms</p> : null}
                  </div>
                  {telemetry ? <div><span className="detail-label">{t("members.onlineSince")}</span><OnlineSince member={member} nowMs={nowMs} /></div> : null}
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
