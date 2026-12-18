"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { LogOut, NavArrowDown, WarningTriangle } from "iconoir-react";
import { createAdminSession, createPagedFeed, usePagedFeed } from "@/controller";
import {
  type AdminAuditEvent,
  type AdminAuditEventType,
  type AdminAuditQuery,
} from "@/domain/types";
import { useI18n } from "@/i18n/provider";
import { AuditActorLine, AuditTime, RANGE_LABELS, RANGES, auditQuery, type RangeKey } from "./audit-panel";
import { PortalPage } from "./portal-shell";
import { Button, Skeleton, Spinner } from "./ui";
import { usePortalApi } from "./api-provider";
import { useResource } from "./use-resource";

type TypeFilter = AdminAuditEventType | "all";

const ADMIN_AUDIT_TYPE_GROUPS = [
  {
    labelKey: "adminAudit.groupLifecycle",
    types: [
      "network.created",
      "network.active",
      "network.disabled",
      "network.label_updated",
      "network.deleted",
    ] as const satisfies readonly AdminAuditEventType[],
  },
  {
    labelKey: "adminAudit.groupGrants",
    types: [
      "grant.claim.issued",
      "grant.reset.issued",
      "grant.rebind.issued",
      "grant.revoked",
      "grant.claim.consumed",
      "grant.reset.consumed",
      "grant.rebind.consumed",
    ] as const satisfies readonly AdminAuditEventType[],
  },
  {
    labelKey: "adminAudit.groupCredentials",
    types: [
      "network.password_changed",
      "network.bearer_rotated",
    ] as const satisfies readonly AdminAuditEventType[],
  },
] as const;

function AdminAuditRow({ event }: { event: AdminAuditEvent }) {
  const { locale, t } = useI18n();
  return (
    <li className="audit-row">
      <div className="identifier">
        <p className="audit-type">{t(`registryAudit.${event.type}`)}</p>
        <AuditActorLine actor={event.actor} />
      </div>
      <div className="identifier">
        {event.maskedNetworkId === null ? (
          <p className="member-secondary">{t("adminAudit.unscoped")}</p>
        ) : (
          <>
            <p className="member-name">{event.privateLabel || t("app.network")}</p>
            <p className="member-secondary mono">{event.maskedNetworkId}</p>
          </>
        )}
      </div>
      <AuditTime timestampMs={event.timestampMs} locale={locale} />
    </li>
  );
}

/** Registry events across every Network, for the Admin only; member changes never appear here. */
export function AdminAuditScreen() {
  const { t } = useI18n();
  const api = usePortalApi();
  const session = useMemo(() => createAdminSession(api, (href) => window.location.replace(href)), [api]);
  // A failed session check other than an expired session still shows the page; its own load then reports the failure.
  const { data: authenticated } = useResource(() => session.start().then(() => true, () => true), [session]);
  const [type, setType] = useState<TypeFilter>("all");
  const [range, setRange] = useState<RangeKey>("all");
  const feed = useMemo(() => createPagedFeed((query: AdminAuditQuery, cursor: string | null) => (
    session.guard(api.adminAuditEvents(cursor ? { ...query, cursor } : query))
  )), [api, session]);
  const { result, loading, moreBusy, moreFailed } = usePagedFeed(feed);

  useEffect(() => {
    if (authenticated) feed.setQuery(auditQuery(type, range));
  }, [feed, authenticated, type, range]);

  const filtered = type !== "all" || range !== "all";

  return (
    <PortalPage
      labelledBy="admin-audit-title"
      action={(
        <>
          <Link className="quiet-link" href="/admin/">{t("adminAudit.back")}</Link>
          <Button iconOnly variant="quiet" onClick={() => void session.logout()} aria-label={t("app.logout")}>
            <LogOut width={18} height={18} aria-hidden="true" />
          </Button>
        </>
      )}
    >
      <section className="admin-heading">
        <div>
          <h1 className="directory-title" id="admin-audit-title">{t("adminAudit.title")}</h1>
          <p className="directory-description">{t("adminAudit.description")}</p>
        </div>
        {loading && result ? <Spinner /> : null}
      </section>

      <section className="surface surface-section" aria-busy={!result || loading}>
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
              {ADMIN_AUDIT_TYPE_GROUPS.map((group) => (
                <optgroup key={group.labelKey} label={t(group.labelKey)}>
                  {group.types.map((item) => <option key={item} value={item}>{t(`registryAudit.${item}`)}</option>)}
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
        ) : result.page.events.length === 0 ? (
          <p className="quiet-empty">{filtered ? t("audit.noResults") : t("adminAudit.empty")}</p>
        ) : (
          <>
            <ol className="audit-list" aria-label={t("audit.list")}>
              {result.page.events.map((event) => <AdminAuditRow key={event.id} event={event} />)}
            </ol>
            {moreFailed ? <p className="field-error" role="alert">{t("audit.error")}</p> : null}
            {result.page.nextCursor ? (
              <div className="audit-more">
                <Button variant="secondary" onClick={() => void feed.loadMore()} disabled={moreBusy || loading}>
                  {moreBusy ? <Spinner /> : null}<span>{t("audit.loadMore")}</span>
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>
    </PortalPage>
  );
}
