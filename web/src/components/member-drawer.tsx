"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CheckCircle, Key, ShieldCheck, Trash, WarningTriangle } from "iconoir-react";
import {
  formatRelativeTime,
  type DeviceInfo,
  type FrontendApi,
  type IpRange,
  type Member,
  type MemberPatch,
} from "@/domain";
import { useI18n } from "@/i18n/provider";
import { AuditRow } from "./audit-panel";
import { ErrorBlock, useDialogError, useMemberDraft } from "./member-dialogs";
import { useResource } from "./use-resource";
import { MemberStatus } from "./member-status";
import { Modal } from "./modal";
import { Button, FieldError, Skeleton, Spinner, StatusBadge } from "./ui";

/** How many of the Member's most recent Audit events the drawer lists. */
export const MEMBER_AUDIT_LIMIT = 20;

export function memberDisplayName(member: Member, t: ReturnType<typeof useI18n>["t"]): string {
  return member.name || (member.controller ? t("members.controller") : t("members.unnamed"));
}

function Fact({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="detail-item">
      <dt className="detail-term">{label}</dt>
      <dd className={`detail-value${mono ? " mono" : ""}`}>{children}</dd>
    </div>
  );
}

function Section({ id, title, children, hint }: { id: string; title: string; children: ReactNode; hint?: string }) {
  return (
    <section className="drawer-section" aria-labelledby={id}>
      <h3 className="drawer-section-title" id={id}>{title}</h3>
      {hint ? <p className="drawer-section-hint">{hint}</p> : null}
      {children}
    </section>
  );
}

/** Secondary transport data, Physical IP included: present only behind a closed disclosure. */
function Diagnostics({ deviceInfo }: { deviceInfo: DeviceInfo }) {
  const { t } = useI18n();
  const rows = [
    { key: "virtualMac", label: t("deviceInfo.virtualMac"), hint: t("deviceInfo.virtualMacHint"), value: deviceInfo.virtualMac, mono: true },
    { key: "physicalIp", label: t("deviceInfo.physicalIp"), hint: t("deviceInfo.physicalIpHint"), value: deviceInfo.physicalIp, mono: true },
    { key: "os", label: t("deviceInfo.os"), value: deviceInfo.os, mono: false },
    { key: "architecture", label: t("deviceInfo.architecture"), value: deviceInfo.architecture, mono: true },
  ].filter((row) => row.value !== null);

  return (
    <details className="device-info">
      <summary className="device-info-summary">{t("deviceInfo.title")}</summary>
      <div className="device-info-content">
        {rows.length > 0 ? (
          <dl className="device-info-list">
            {rows.map((row) => (
              <div className="device-info-item" key={row.key}>
                <dt className="device-info-label">{row.label}</dt>
                <dd className={`device-info-value${row.mono ? " mono" : ""}`}>{row.value}</dd>
                {row.hint ? <dd className="device-info-hint">{row.hint}</dd> : null}
              </div>
            ))}
          </dl>
        ) : (
          <p className="device-info-empty">{t("deviceInfo.empty")}</p>
        )}
      </div>
    </details>
  );
}

function MemberAudit({ api, nodeId, revision }: { api: FrontendApi; nodeId: string; revision: number }) {
  const { t } = useI18n();
  const { data: events, failed, loading, settled, retry } = useResource(async () => {
    const page = await api.auditEvents({ nodeId, limit: MEMBER_AUDIT_LIMIT });
    // A page without member events cannot answer "what changed on this member".
    if (page.memberAudit !== "available") throw new Error(page.memberAudit);
    return page.events;
  }, [api, nodeId, revision]);

  return (
    <Section id="member-drawer-activity" title={t("drawer.activity")} hint={t("drawer.activityHint", { count: MEMBER_AUDIT_LIMIT })}>
      <div aria-busy={loading}>
        {!settled ? (
          <div aria-hidden="true"><Skeleton height={36} /><div style={{ height: 8 }} /><Skeleton height={36} /></div>
        ) : failed || !events ? (
          <div className="drawer-inline-error" role="alert">
            <span>{t("audit.error")}</span>
            <Button variant="secondary" onClick={retry}>{t("audit.retry")}</Button>
          </div>
        ) : events.length === 0 ? (
          <p className="device-info-empty">{t("drawer.activityEmpty")}</p>
        ) : (
          <ol className="audit-list drawer-audit-list" aria-label={t("drawer.activity")}>
            {events.map((event) => <AuditRow key={event.id} event={event} showMember={false} />)}
          </ol>
        )}
      </div>
    </Section>
  );
}

type MemberDrawerProps = {
  api: FrontendApi;
  member: Member;
  usableIpRange: IpRange;
  nowMs: number;
  /** A mutation is running. */
  busy: boolean;
  /** False while the console only has a stale snapshot. */
  writesEnabled: boolean;
  /** The backend offers `memberTelemetry`: show Online since and Direct / Relayed. */
  telemetry: boolean;
  /** The backend offers `audit`: list the Member's recent Audit events. */
  audit: boolean;
  onClose: () => void;
  onUpdate: (nodeId: string, patch: MemberPatch) => Promise<void>;
  /** Authorizes the member, applying any name or IP edits typed but not yet saved. */
  onAuthorize: (nodeId: string, patch?: MemberPatch) => Promise<void>;
  onDeauthorize: (nodeId: string) => Promise<void>;
  onDelete: (nodeId: string) => Promise<void>;
};

export function MemberDrawer({
  api,
  member,
  usableIpRange,
  nowMs,
  busy,
  writesEnabled,
  telemetry,
  audit,
  onClose,
  onUpdate,
  onAuthorize,
  onDeauthorize,
  onDelete,
}: MemberDrawerProps) {
  const { locale, t } = useI18n();
  const { name, ip, setName, setIp, setTouched, reading, nameError, ipError } = useMemberDraft(member, usableIpRange);
  const [confirming, setConfirming] = useState<"deauthorize" | "delete" | null>(null);
  const [auditRevision, setAuditRevision] = useState(0);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const { error, setError, clear } = useDialogError();
  const locked = busy || !writesEnabled;
  const displayName = memberDisplayName(member, t);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);


  const run = async (action: () => Promise<void>, after?: () => void) => {
    try {
      clear();
      await action();
      setAuditRevision((value) => value + 1);
      after?.();
    } catch (reason) {
      setError(reason);
    }
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTouched(true);
    if (!reading.changed || !reading.valid) return;
    await run(() => onUpdate(member.nodeId, reading.patch), () => setTouched(false));
  };

  const authorize = async () => {
    setTouched(true);
    // Authorize is the decision; edits typed beside it ride along instead of being dropped.
    if (reading.changed && !reading.valid) return;
    await run(() => onAuthorize(member.nodeId, reading.changed ? reading.patch : undefined), () => setTouched(false));
  };

  const confirm = async () => {
    if (confirming === "delete") await run(() => onDelete(member.nodeId), onClose);
    else if (confirming === "deauthorize") await run(() => onDeauthorize(member.nodeId), () => setConfirming(null));
  };

  const joined = member.creationTime === null
    ? "—"
    : new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(member.creationTime);
  const onlineSince = member.online === true ? formatRelativeTime(member.onlineSinceMs, nowMs, locale) : null;

  return (
    <Modal onClose={onClose} variant="sheet" title={displayName}>
      <ErrorBlock error={error} />

      <Section id="member-drawer-overview" title={t("drawer.overview")}>
        <dl className="detail-list">
          <Fact label={t("members.nodeId")} mono>{member.nodeId}</Fact>
          <Fact label={t("drawer.managedIp")} mono={member.ipAssignments.length > 0}>
            {member.ipAssignments.length > 0 ? member.ipAssignments.join(", ") : t("members.noIp")}
          </Fact>
          <Fact label={t("drawer.authorization")}>
            <span className="status-line" style={{ gap: 6, flexWrap: "wrap" }}>
              {member.authorized ? t("drawer.authorized") : <StatusBadge tone="pending">{t("drawer.unauthorized")}</StatusBadge>}
              {member.controller ? <StatusBadge tone="protected"><ShieldCheck width={13} height={13} aria-hidden="true" />{t("members.controller")}</StatusBadge> : null}
            </span>
          </Fact>
          <Fact label={t("drawer.joined")}>{joined}</Fact>
        </dl>
      </Section>

      <Section id="member-drawer-connection" title={t("drawer.connection")}>
        <dl className="detail-list">
          <Fact label={t("members.status")}><MemberStatus member={member} /></Fact>
          {telemetry ? <Fact label={t("members.onlineSince")}>{onlineSince ?? "—"}</Fact> : null}
          <Fact label={t("members.seen")}>{formatRelativeTime(member.lastSeenMs, nowMs, locale) ?? t("members.neverSeen")}</Fact>
          <Fact label={t("members.latency")}>{member.latency !== null ? `${member.latency} ms` : "—"}</Fact>
          {telemetry ? (
            <Fact label={t("drawer.path")}>
              {member.pathType ? t(member.pathType === "direct" ? "members.direct" : "members.relayed") : "—"}
            </Fact>
          ) : null}
          <Fact label={t("drawer.clientVersion")} mono={member.clientVersion !== null}>{member.clientVersion ?? "—"}</Fact>
        </dl>
        <Diagnostics deviceInfo={member.deviceInfo} />
      </Section>

      <Section id="member-drawer-manage" title={t("drawer.manage")}>
        {member.protected ? (
          <div className="modal-alert" id="member-drawer-protected"><ShieldCheck width={18} height={18} aria-hidden="true" /><span>{t("manage.protected")}</span></div>
        ) : null}
        <form id="member-drawer-form" onSubmit={onSubmit} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="member-drawer-name">{t("manage.name")}</label>
            <input
              className="input"
              id="member-drawer-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => setTouched(true)}
              disabled={locked}
              aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? "member-drawer-name-error" : "member-drawer-name-hint"}
            />
            {nameError ? <FieldError id="member-drawer-name-error">{t(nameError)}</FieldError> : <p className="field-hint" id="member-drawer-name-hint">{t("manage.nameHint")}</p>}
          </div>
          {!member.protected ? (
            <div className="field">
              <label className="field-label" htmlFor="member-drawer-ip">{t("manage.ip")}</label>
              <input
                className="input mono"
                id="member-drawer-ip"
                value={ip}
                onChange={(event) => setIp(event.target.value)}
                onBlur={() => setTouched(true)}
                inputMode="decimal"
                autoComplete="off"
                disabled={locked}
                aria-invalid={Boolean(ipError)}
                aria-describedby={ipError ? "member-drawer-ip-error" : "member-drawer-ip-hint"}
              />
              {ipError
                ? <FieldError id="member-drawer-ip-error">{t(ipError, { first: usableIpRange.first, last: usableIpRange.last })}</FieldError>
                : <p className="field-hint" id="member-drawer-ip-hint">{t("manage.ipHint", { first: usableIpRange.first, last: usableIpRange.last })}</p>}
            </div>
          ) : null}
          <div className="drawer-form-actions">
            <Button variant={member.authorized ? "primary" : "secondary"} type="submit" disabled={locked || !reading.changed || Boolean(nameError || ipError)}>
              {busy ? <Spinner /> : null}{busy ? t("manage.saving") : t("manage.save")}
            </Button>
          </div>
        </form>

        {confirming ? (
          <div className="drawer-confirm" role="group" aria-labelledby="member-drawer-confirm-title">
            <p className="drawer-confirm-title" id="member-drawer-confirm-title">
              {confirming === "delete" ? t("manage.deleteTitle") : t("manage.deauthorizeTitle")}
            </p>
            <p className="drawer-confirm-body">{confirming === "delete" ? t("manage.deleteBody") : t("manage.deauthorizeBody")}</p>
            <div className="inline-actions">
              <Button variant="quiet" onClick={() => setConfirming(null)} disabled={busy}>{t("common.cancel")}</Button>
              <Button variant="danger" onClick={() => void confirm()} disabled={locked} ref={confirmRef}>
                {busy ? <Spinner /> : <WarningTriangle width={18} height={18} aria-hidden="true" />}
                {t("manage.confirm")}
              </Button>
            </div>
          </div>
        ) : (
          <div className={member.authorized ? "danger-zone" : "danger-zone danger-zone-pending"}>
            {member.authorized ? (
              <>
                <p className="field-hint danger-zone-hint">{t("manage.dangerHint")}</p>
                <Button
                  variant="secondary"
                  onClick={() => setConfirming("deauthorize")}
                  disabled={locked || member.protected}
                  aria-describedby={member.protected ? "member-drawer-protected" : undefined}
                >
                  <Key width={18} height={18} aria-hidden="true" />{t("manage.deauthorize")}
                </Button>
              </>
            ) : (
              <Button variant="primary" onClick={() => void authorize()} disabled={locked}>
                <CheckCircle width={18} height={18} aria-hidden="true" />{t("drawer.authorize")}
              </Button>
            )}
            <Button
              variant="danger"
              onClick={() => setConfirming("delete")}
              disabled={locked || member.protected}
              aria-describedby={member.protected ? "member-drawer-protected" : undefined}
            >
              <Trash width={18} height={18} aria-hidden="true" />{t("manage.delete")}
            </Button>
          </div>
        )}
      </Section>

      {audit ? <MemberAudit api={api} nodeId={member.nodeId} revision={auditRevision} /> : null}
    </Modal>
  );
}
