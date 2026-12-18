"use client";

import { useEffect, useMemo, useState } from "react";
import { InfoCircle, NavArrowDown, WarningTriangle } from "iconoir-react";
import { createPagedFeed, usePagedFeed } from "@/controller";
import {
  AUDIT_EVENT_TYPES,
  type AuditActor,
  type AuditEvent,
  type AuditEventType,
  type AuditPage,
  type AuditQuery,
  type FrontendApi,
  type MemberAuditState,
} from "@/domain/types";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { notificationReasonText } from "./notifications-panel";
import { Button, Skeleton, Spinner } from "./ui";

const PAGE_SIZE = 50;
const DAY_MS = 86_400_000;
export const RANGES = { all: null, "1d": DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS } as const;
export type RangeKey = keyof typeof RANGES;
type TypeFilter = AuditEventType | "all";

const TYPE_LABELS: Record<AuditEventType, MessageKey> = {
  "member.approved": "audit.typeApproved",
  "member.rejected": "audit.typeRejected",
  "member.updated": "audit.typeUpdated",
  "member.deauthorized": "audit.typeDeauthorized",
  "member.deleted": "audit.typeDeleted",
  "config.updated": "audit.typeConfigUpdated",
  "network.password_changed": "registryAudit.network.password_changed",
  "grant.claim.consumed": "registryAudit.grant.claim.consumed",
  "grant.reset.consumed": "registryAudit.grant.reset.consumed",
  "grant.rebind.consumed": "registryAudit.grant.rebind.consumed",
  "channel.created": "audit.typeChannelCreated",
  "channel.updated": "audit.typeChannelUpdated",
  "channel.deleted": "audit.typeChannelDeleted",
  "channel.delivery_failed": "audit.typeChannelFailed",
};

type AuditTypeGroup = "member" | "registry" | "configNotifications";

const TYPE_GROUP_ORDER: readonly AuditTypeGroup[] = ["member", "registry", "configNotifications"];

const TYPE_GROUP_LABELS: Record<AuditTypeGroup, MessageKey> = {
  member: "audit.groupMember",
  registry: "audit.groupRegistry",
  configNotifications: "audit.groupConfigNotifications",
};

const TYPE_GROUPS: Record<AuditEventType, AuditTypeGroup> = {
  "member.approved": "member",
  "member.rejected": "member",
  "member.updated": "member",
  "member.deauthorized": "member",
  "member.deleted": "member",
  "network.password_changed": "registry",
  "grant.claim.consumed": "registry",
  "grant.reset.consumed": "registry",
  "grant.rebind.consumed": "registry",
  "config.updated": "configNotifications",
  "channel.created": "configNotifications",
  "channel.updated": "configNotifications",
  "channel.deleted": "configNotifications",
  "channel.delivery_failed": "configNotifications",
};

const MEMBER_AUDIT_NOTICES: Record<Exclude<MemberAuditState, "available">, MessageKey> = {
  unavailable: "audit.memberUnavailable",
  unsupported: "audit.memberUnsupported",
};

export const RANGE_LABELS: Record<RangeKey, MessageKey> = {
  all: "audit.rangeAll",
  "1d": "audit.range1d",
  "7d": "audit.range7d",
  "30d": "audit.range30d",
};

/** Only these field names are worth repeating; authorization and deletion are implied by the event type. */
const FIELD_LABELS: Partial<Record<string, MessageKey>> = {
  name: "audit.fieldName",
  ipAssignments: "audit.fieldIp",
  enabled: "audit.fieldEnabled",
  locale: "audit.fieldLocale",
  url: "audit.fieldUrl",
  hmacKey: "audit.fieldHmacKey",
  botToken: "audit.fieldBotToken",
  chatId: "audit.fieldChatId",
  enableBroadcast: "networkConfig.broadcast",
  mtu: "networkConfig.mtu",
  multicastLimit: "networkConfig.multicastLimit",
  v4AssignMode: "networkConfig.v4",
  v6AssignMode: "networkConfig.v6",
  routes: "networkConfig.routes",
  ipAssignmentPools: "networkConfig.pools",
  dns: "networkConfig.dns",
};

/** The first-page query for a type filter and a time range, counted back from now. */
export function auditQuery<T extends string>(type: T | "all", range: RangeKey): { types?: T[]; sinceMs?: number; limit: number } {
  const window = RANGES[range];
  return {
    ...(type === "all" ? {} : { types: [type] }),
    ...(window === null ? {} : { sinceMs: Date.now() - window }),
    limit: PAGE_SIZE,
  };
}

const ACTOR_LABELS: Record<AuditActor, MessageKey> = {
  owner: "audit.actorOwner",
  admin: "audit.actorAdmin",
  system: "audit.actorSystem",
};

/** Who made the change, as a role; a dash for an event recorded before actors were. */
export function AuditActorLine({ actor }: { actor: AuditActor | null }) {
  const { t } = useI18n();
  return (
    <p className="member-secondary audit-actor">
      {t("audit.actor", { actor: t(actor === null ? "audit.actorUnknown" : ACTOR_LABELS[actor]) })}
    </p>
  );
}

export function AuditTime({ timestampMs, locale }: { timestampMs: number; locale: string }) {
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestampMs);
  return <time className="audit-time" dateTime={new Date(timestampMs).toISOString()}>{time}</time>;
}

/** One event; `showMember: false` drops the member column where the member is already known. */
export function AuditRow({
  event,
  name,
  showMember = true,
  onOpenMember,
}: {
  event: AuditEvent;
  name?: string;
  showMember?: boolean;
  onOpenMember?: (nodeId: string) => void;
}) {
  const { locale, t } = useI18n();
  const fields = (event.source === "registry" ? [] : event.changedFields)
    .map((field) => FIELD_LABELS[field])
    .filter((key): key is MessageKey => key !== undefined)
    .map((key) => t(key))
    .join(t("audit.fieldSeparator"));
  const memberNodeId = event.source !== "registry" ? event.nodeId : null;
  return (
    <li className="audit-row">
      <div className="identifier">
        <p className="audit-type">{t(TYPE_LABELS[event.type])}</p>
        {fields ? <p className="member-secondary">{t("audit.changed", { fields })}</p> : null}
        {event.source === "channel" && event.type === "channel.delivery_failed" ? (
          <p className="member-secondary">{t("audit.reason", { reason: notificationReasonText(t, event.reason) })}</p>
        ) : null}
        <AuditActorLine actor={event.actor} />
      </div>
      {showMember ? (
        <div className="identifier">
          {name ? (
            memberNodeId !== null && onOpenMember ? (
              <p className="member-name">
                <button type="button" className="member-link" onClick={() => onOpenMember(memberNodeId)} title={name}>
                  {name}
                </button>
              </p>
            ) : (
              <p className="member-name" title={name}>{name}</p>
            )
          ) : null}
          {event.source === "registry" ? (
            <p className="member-secondary">{t("audit.wholeNetwork")}</p>
          ) : event.nodeId !== null ? (
            <p className="member-secondary mono">{event.nodeId}</p>
          ) : event.source === "channel" ? (
            <p className="member-secondary mono">{t("audit.channel", { id: event.channelId })}</p>
          ) : (
            <p className="member-secondary">{t("audit.wholeNetwork")}</p>
          )}
        </div>
      ) : null}
      <AuditTime timestampMs={event.timestampMs} locale={locale} />
    </li>
  );
}

export function AuditPanel({
  api,
  memberNames,
  onOpenMember,
}: {
  api: FrontendApi;
  memberNames: ReadonlyMap<string, string>;
  onOpenMember?: (nodeId: string) => void;
}) {
  const { t } = useI18n();
  const [type, setType] = useState<TypeFilter>("all");
  const [range, setRange] = useState<RangeKey>("all");
  const feed = useMemo(
    () => createPagedFeed((query: AuditQuery, cursor: string | null) => api.auditEvents(cursor ? { ...query, cursor } : query)),
    [api],
  );
  const { result, loading, moreBusy, moreFailed } = usePagedFeed(feed);

  useEffect(() => {
    feed.setQuery(auditQuery(type, range));
  }, [feed, type, range]);

  const filtered = type !== "all" || range !== "all";
  const clearFilters = () => {
    setType("all");
    setRange("all");
  };

  return (
    <section className="surface surface-section" aria-labelledby="audit-heading" aria-busy={!result || loading}>
      <div className="section-heading">
        <div>
          <h1 className="page-title" id="audit-heading">{t("audit.title")}</h1>
          <p className="section-count">{t("audit.description")}</p>
        </div>
        {loading && result ? <Spinner /> : null}
      </div>

      <div className="toolbar audit-toolbar">
        <label className="select-wrap">
          <span className="sr-only">{t("audit.filterType")}</span>
          <select
            className="select"
            value={type}
            onChange={(event) => setType(event.target.value as TypeFilter)}
            aria-label={t("audit.filterType")}
          >
            <option value="all">{t("audit.typeAll")}</option>
            {TYPE_GROUP_ORDER.map((group) => (
              <optgroup key={group} label={t(TYPE_GROUP_LABELS[group])}>
                {AUDIT_EVENT_TYPES.filter((item) => TYPE_GROUPS[item] === group).map((item) => (
                  <option key={item} value={item}>{t(TYPE_LABELS[item])}</option>
                ))}
              </optgroup>
            ))}
          </select>
          <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
        </label>
        <label className="select-wrap">
          <span className="sr-only">{t("audit.filterRange")}</span>
          <select
            className="select"
            value={range}
            onChange={(event) => setRange(event.target.value as RangeKey)}
            aria-label={t("audit.filterRange")}
          >
            {(Object.keys(RANGES) as RangeKey[]).map((item) => <option key={item} value={item}>{t(RANGE_LABELS[item])}</option>)}
          </select>
          <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
        </label>
      </div>

      {!result ? (
        <div aria-hidden="true"><Skeleton height={44} /><div style={{ height: 10 }} /><Skeleton height={44} /></div>
      ) : !result.ok ? (
        <div className="health-banner health-banner-danger" role="alert">
          <WarningTriangle width={21} height={21} aria-hidden="true" />
          <div className="health-copy"><p className="health-body">{t("audit.error")}</p></div>
          <Button variant="secondary" onClick={() => feed.retry()} disabled={loading}>{t("audit.retry")}</Button>
        </div>
      ) : (
        <>
          {result.page.memberAudit !== "available" ? (
            <div className="health-banner" role="status">
              <InfoCircle width={21} height={21} aria-hidden="true" />
              <div className="health-copy"><p className="health-body">{t(MEMBER_AUDIT_NOTICES[result.page.memberAudit])}</p></div>
            </div>
          ) : null}
          <AuditResults
            page={result.page}
            memberNames={memberNames}
            filtered={filtered}
            moreFailed={moreFailed}
            moreBusy={moreBusy}
            loading={loading}
            onLoadMore={() => void feed.loadMore()}
            onClearFilters={clearFilters}
            onOpenMember={onOpenMember}
          />
        </>
      )}
    </section>
  );
}

function AuditResults({
  page,
  memberNames,
  filtered,
  moreFailed,
  moreBusy,
  loading,
  onLoadMore,
  onClearFilters,
  onOpenMember,
}: {
  page: AuditPage;
  memberNames: ReadonlyMap<string, string>;
  filtered: boolean;
  moreFailed: boolean;
  moreBusy: boolean;
  loading: boolean;
  onLoadMore: () => void;
  onClearFilters: () => void;
  onOpenMember?: (nodeId: string) => void;
}) {
  const { t } = useI18n();
  return page.events.length === 0 ? (
    <div className="empty-state">
      <p className="quiet-empty">{filtered ? t("audit.noResults") : t("audit.empty")}</p>
      {filtered ? (
        <div className="empty-actions">
          <Button variant="secondary" onClick={onClearFilters}>{t("common.clearFilters")}</Button>
        </div>
      ) : null}
    </div>
  ) : (
    <>
      <ol className="audit-list" aria-label={t("audit.list")}>
        {page.events.map((event) => (
          <AuditRow
            key={event.id}
            event={event}
            name={event.source !== "registry" && event.nodeId !== null ? memberNames.get(event.nodeId) : undefined}
            onOpenMember={onOpenMember}
          />
        ))}
      </ol>
      {moreFailed ? <p className="field-error" role="alert">{t("audit.error")}</p> : null}
      {page.nextCursor ? (
        <div className="audit-more">
          <Button variant="secondary" onClick={onLoadMore} disabled={moreBusy || loading}>
            {moreBusy ? <Spinner /> : null}<span>{t("audit.loadMore")}</span>
          </Button>
        </div>
      ) : null}
    </>
  );
}
