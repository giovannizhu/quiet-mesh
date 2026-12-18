"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { CheckCircle, InfoCircle, LogOut, Plus, Refresh, Settings, WarningCircle, WarningTriangle } from "iconoir-react";
import { createConsoleController, useConsoleController } from "@/controller";
import {
  countOnlineStates,
  formatRelativeTime,
  splitMembers,
  type Member,
  type MemberPatch,
  type MemberStatusFilter,
  type NetworkContext,
} from "@/domain";
import { networkHref } from "@/domain/routes";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { AuditPanel } from "./audit-panel";
import { useCapabilities } from "./use-capabilities";
import { BrandMark } from "./brand";
import { ConnectivityPanel } from "./connectivity-panel";
import { HeaderControls } from "./header-controls";
import { ApproveDialog, JoinDeviceSheet, RejectDialog } from "./member-dialogs";
import { MemberDrawer } from "./member-drawer";
import { MemberHeading, MemberList } from "./member-list";
import { Modal } from "./modal";
import { NetworkConfigPanel } from "./network-config-panel";
import { NetworkSettingsDialog } from "./network-settings-dialog";
import { NotificationsPanel } from "./notifications-panel";
import { Button, Skeleton, Spinner, StatusBadge } from "./ui";
import { useRelativeClock } from "./use-relative-clock";
import { useFrontendApi } from "./api-provider";

type ToastState = { id: number; key: MessageKey } | null;
type ConsoleView = "members" | "audit" | "config" | "connectivity" | "notifications";
type ViewSwitchOptions = { focusSearch?: boolean; focusTab?: boolean };
type PendingSwitch = ViewSwitchOptions & { view: ConsoleView };

const TAB_LABELS: Record<ConsoleView, MessageKey> = {
  members: "console.viewMembers",
  audit: "console.viewAudit",
  config: "console.viewConfig",
  connectivity: "console.viewConnectivity",
  notifications: "console.viewNotifications",
};

/** Preserves both the controller prefix and the network-unique trailing hex characters on narrow screens. */
function formatCompactNetworkId(networkId: string): string {
  return networkId.length > 10 ? `${networkId.slice(0, 4)}…${networkId.slice(-4)}` : networkId;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]') !== null;
}

function ConsoleTab({
  view,
  active,
  onSelect,
  onKeyDown,
  buttonRef,
  children,
}: {
  view: ConsoleView;
  active: ConsoleView;
  onSelect: (view: ConsoleView) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, view: ConsoleView) => void;
  buttonRef: (node: HTMLButtonElement | null) => void;
  children: ReactNode;
}) {
  const selected = active === view;
  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={`console-tab-${view}`}
      className="console-tab"
      aria-selected={selected}
      aria-controls={selected || view === "members" ? `console-panel-${view}` : undefined}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(view)}
      onKeyDown={(event) => onKeyDown(event, view)}
    >
      {children}
    </button>
  );
}

function ConsoleSkeleton() {
  return (
    <div className="stack" aria-hidden="true">
      <div className="surface surface-section"><Skeleton width="24%" height={18} /><div style={{ height: 16 }} /><Skeleton height={52} /></div>
      <div className="surface summary-strip">
        {[0, 1, 2, 3].map((index) => <div className="summary-item" key={index}><Skeleton width="55%" height={11} /><div style={{ height: 9 }} /><Skeleton width={38} height={24} /></div>)}
      </div>
      <div className="surface surface-section"><Skeleton width="18%" height={18} /><div style={{ height: 18 }} /><Skeleton height={44} /><div style={{ height: 16 }} /><Skeleton height={210} /></div>
    </div>
  );
}

export function ConsoleScreen({ networkId, context }: { networkId: string; context: NetworkContext }) {
  const { locale, t } = useI18n();
  const api = useFrontendApi(networkId);
  const controller = useMemo(
    () => createConsoleController(api, { usableIpRange: context.usableIpRange }),
    [api, context.usableIpRange],
  );
  const state = useConsoleController(controller);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<MemberStatusFilter>("all");
  const [approveMember, setApproveMember] = useState<Member | null>(null);
  const [rejectMember, setRejectMember] = useState<Member | null>(null);
  const [detailMember, setDetailMember] = useState<Member | null>(null);
  const [joinOpen, setJoinOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);
  const [notificationsDirty, setNotificationsDirty] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  const [toast, setToast] = useState<ToastState>(null);
  const toastTimer = useRef<number | null>(null);
  const tabRefs = useRef<Partial<Record<ConsoleView, HTMLButtonElement | null>>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const pendingFocusSearchRef = useRef(false);
  const [view, setView] = useState<ConsoleView>("members");
  const declares = useCapabilities(api);
  const configAvailable = declares("networkConfig");
  const telemetryAvailable = declares("memberTelemetry");
  const peersAvailable = declares("peers");
  const notificationsAvailable = declares("notifications");
  // Member changes are recorded only by a backend declaring `audit`; the drawer's list depends on it.
  const memberAuditAvailable = declares("audit");
  // The Audit view is always offered: Registry events are there even when the backend records no member changes.
  const activeView = (view === "config" && !configAvailable)
    || (view === "connectivity" && !peersAvailable)
    || (view === "notifications" && !notificationsAvailable)
    ? "members"
    : view;

  const visibleViews = useMemo<ConsoleView[]>(() => {
    const views: ConsoleView[] = ["members", "audit"];
    if (configAvailable) views.push("config");
    if (peersAvailable) views.push("connectivity");
    if (notificationsAvailable) views.push("notifications");
    return views;
  }, [configAvailable, peersAvailable, notificationsAvailable]);

  const activeDirty = (activeView === "config" && configDirty)
    || (activeView === "notifications" && notificationsDirty);

  const { pending, authorized } = useMemo(() => splitMembers(state.snapshot), [state.snapshot]);
  const counts = useMemo(() => countOnlineStates(authorized), [authorized]);
  const mutationBusy = state.mutationPending !== null;
  const nowMs = useRelativeClock(state.snapshot?.observedAtMs ?? 0);
  const memberNames = useMemo(
    () => new Map((state.snapshot?.members ?? []).filter((member) => member.name).map((member) => [member.nodeId, member.name])),
    [state.snapshot],
  );
  const openMemberById = useCallback((nodeId: string) => {
    const member = state.snapshot?.members.find((item) => item.nodeId === nodeId);
    if (member) setDetailMember(member);
  }, [state.snapshot]);
  // The drawer follows the latest snapshot; it keeps the last known copy once the member is gone.
  const drawerMember = detailMember
    ? state.snapshot?.members.find((member) => member.nodeId === detailMember.nodeId) ?? detailMember
    : null;

  const focusMemberSearch = useCallback(() => {
    const input = searchInputRef.current ?? document.getElementById("member-search-input");
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }, []);

  const commitViewChange = useCallback((nextView: ConsoleView, options?: ViewSwitchOptions) => {
    if (options?.focusSearch) {
      pendingFocusSearchRef.current = true;
    }
    setView(nextView);
    if (options?.focusTab) {
      window.requestAnimationFrame(() => tabRefs.current[nextView]?.focus());
    }
  }, []);

  const requestViewChange = useCallback((nextView: ConsoleView, options?: ViewSwitchOptions) => {
    if (nextView === activeView) {
      if (options?.focusSearch) focusMemberSearch();
      if (options?.focusTab) tabRefs.current[nextView]?.focus();
      return;
    }
    if (activeDirty) {
      setPendingSwitch({ view: nextView, ...options });
      return;
    }
    commitViewChange(nextView, options);
  }, [activeDirty, activeView, commitViewChange, focusMemberSearch]);

  const confirmDiscardAndSwitch = () => {
    if (!pendingSwitch) return;
    const next = pendingSwitch;
    if (activeView === "config") setConfigDirty(false);
    if (activeView === "notifications") setNotificationsDirty(false);
    setPendingSwitch(null);
    commitViewChange(next.view, { focusSearch: next.focusSearch, focusTab: next.focusTab });
  };

  const handleTabKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, currentView: ConsoleView) => {
    const index = visibleViews.indexOf(currentView);
    if (index === -1) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % visibleViews.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + visibleViews.length) % visibleViews.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = visibleViews.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextView = visibleViews[nextIndex];
    if (nextView) requestViewChange(nextView, { focusTab: true });
  }, [requestViewChange, visibleViews]);

  useEffect(() => {
    if (activeView === "members" && pendingFocusSearchRef.current) {
      pendingFocusSearchRef.current = false;
      window.requestAnimationFrame(() => focusMemberSearch());
    }
  }, [activeView, focusMemberSearch]);

  const modalOpen = approveMember !== null
    || rejectMember !== null
    || detailMember !== null
    || joinOpen
    || settingsOpen
    || logoutConfirmOpen
    || pendingSwitch !== null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (modalOpen || document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;

      if (event.key === "/") {
        event.preventDefault();
        if (activeView === "members") {
          focusMemberSearch();
        } else {
          requestViewChange("members", { focusSearch: true });
        }
        return;
      }

      if (event.key === "r" && !event.shiftKey && !event.repeat) {
        event.preventDefault();
        if (!state.refreshing) {
          void controller.refresh().catch(() => undefined);
        }
        return;
      }

      if (!event.shiftKey && event.key >= "1" && event.key <= "5") {
        const targetView = visibleViews[Number(event.key) - 1];
        if (targetView) {
          event.preventDefault();
          requestViewChange(targetView);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeView, controller, focusMemberSearch, modalOpen, requestViewChange, state.refreshing, visibleViews]);

  useEffect(() => {
    if (state.sessionExpired) {
      const href = networkHref(networkId);
      window.location.replace(`${href}${href.includes("?") ? "&" : "?"}reason=expired`);
    }
  }, [networkId, state.sessionExpired]);

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  const announce = useCallback((key: MessageKey) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), key });
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const approve = async (nodeId: string, patch: MemberPatch) => {
    await controller.approve(nodeId, patch);
    announce("toast.approved");
  };
  const reject = async (nodeId: string) => {
    await controller.reject(nodeId);
    announce("toast.rejected");
  };
  const authorize = async (nodeId: string, patch?: MemberPatch) => {
    await controller.approve(nodeId, patch);
    announce("toast.approved");
  };
  const update = async (nodeId: string, patch: MemberPatch) => {
    await controller.update(nodeId, patch);
    announce("toast.saved");
  };
  const deauthorize = async (nodeId: string) => {
    await controller.deauthorize(nodeId);
    announce("toast.deauthorized");
  };
  const deleteMember = async (nodeId: string) => {
    await controller.deleteMember(nodeId);
    announce("toast.deleted");
  };

  const confirmLogout = async () => {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      await api.logout();
    } finally {
      window.location.replace(networkHref(networkId));
    }
  };

  const lastUpdated = state.snapshot
    ? formatRelativeTime(state.snapshot.observedAtMs, nowMs, locale) ?? "—"
    : "—";

  // Shared by the views that follow the snapshot refresh: Members and Connectivity.
  const refreshMeta = (
    <div className="console-intro-meta">
      <p className="refresh-meta" aria-live="polite">
        {state.refreshing ? t("app.refreshing") : t("app.lastUpdated", { time: lastUpdated })}
      </p>
      <label className="auto-refresh-toggle">
        <input
          type="checkbox"
          role="switch"
          checked={state.autoRefresh}
          onChange={(event) => controller.setAutoRefresh(event.target.checked)}
        />
        <span>{t("app.autoRefresh")}</span>
      </label>
    </div>
  );

  const compactNetworkId = formatCompactNetworkId(networkId);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">{t("app.skip")}</a>
      <header className="topbar">
        <div className="content-shell topbar-inner">
          <div className="brand-cluster">
            <BrandMark />
            <p className="brand-name">{t("app.name")}</p>
            <span className="crumb-sep" aria-hidden="true">/</span>
            <p className="crumb-network identifier">
              <span className="crumb-network-id mono" title={networkId}>
                <span className="crumb-network-id-full">{networkId}</span>
                <span className="crumb-network-id-compact" aria-hidden="true">{compactNetworkId}</span>
              </span>
              <span className="crumb-subnet mono">{context.managedSubnet}</span>
            </p>
          </div>
          <div className="topbar-tools">
            <HeaderControls />
            <span className="topbar-divider" aria-hidden="true" />
            <Button iconOnly variant="quiet" onClick={() => setSettingsOpen(true)} aria-label={t("settings.title")} title={t("settings.title")}>
              <Settings width={18} height={18} aria-hidden="true" />
            </Button>
            <span className="topbar-logout-sep" aria-hidden="true" />
            <Button iconOnly variant="quiet" onClick={() => setLogoutConfirmOpen(true)} aria-label={t("app.logout")} title={t("app.logout")}>
              <LogOut width={18} height={18} aria-hidden="true" />
            </Button>
          </div>
        </div>
        <div className="content-shell console-tabs" role="tablist" aria-label={t("console.views")}>
          {visibleViews.map((tabView) => (
            <ConsoleTab
              key={tabView}
              view={tabView}
              active={activeView}
              onSelect={(next) => requestViewChange(next)}
              onKeyDown={handleTabKeyDown}
              buttonRef={(node) => { tabRefs.current[tabView] = node; }}
            >
              {t(TAB_LABELS[tabView])}
            </ConsoleTab>
          ))}
        </div>
      </header>

      <main className="content-shell main-content" id="main-content">
        <div
          className="console-tabpanel"
          role="tabpanel"
          id="console-panel-members"
          aria-labelledby="console-tab-members"
          hidden={activeView !== "members"}
        >
          {/* Each view brings its own heading; the members view also owns refresh and Add device. */}
          {activeView === "members" ? (
            <div className="console-intro">
              <div>
                <h1 className="page-title">{t("app.console")}</h1>
                {refreshMeta}
              </div>
              <div className="inline-actions">
                <Button iconOnly variant="secondary" onClick={() => void controller.refresh().catch(() => undefined)} disabled={state.refreshing} aria-label={t("app.refresh")} title={t("app.refresh")}>
                  {state.refreshing ? <Spinner /> : <Refresh width={18} height={18} aria-hidden="true" />}
                </Button>
                {/* Approve stays the one filled button while devices wait; Add device steps back. */}
                <Button variant={pending.length === 0 ? "primary" : "secondary"} onClick={() => setJoinOpen(true)}>
                  <Plus width={18} height={18} aria-hidden="true" /><span>{t("app.addDevice")}</span>
                </Button>
              </div>
            </div>
          ) : null}

          <div className="stack">
            {state.stale ? (
              <div className="health-banner health-banner-danger" role="alert">
                <WarningTriangle width={21} height={21} aria-hidden="true" />
                <div className="health-copy"><p className="health-title">{t("health.staleTitle")}</p><p className="health-body">{t("health.staleBody")}</p></div>
                <Button variant="secondary" onClick={() => void controller.refresh().catch(() => undefined)} disabled={state.refreshing}>{t("health.retry")}</Button>
              </div>
            ) : state.snapshot?.peerTelemetry.status === "unavailable" ? (
              <div className="health-banner" role="status">
                <InfoCircle width={21} height={21} aria-hidden="true" />
                <div className="health-copy"><p className="health-title">{t("health.telemetryTitle")}</p><p className="health-body">{t("health.telemetryBody")}</p></div>
              </div>
            ) : null}

            {state.initialLoading && !state.snapshot ? (
              <ConsoleSkeleton />
            ) : !state.snapshot ? (
              <section className="surface surface-section" role="alert">
                <div className="health-copy"><p className="health-title">{t("health.staleTitle")}</p><p className="health-body">{t("error.service")}</p></div>
                <Button style={{ marginTop: 14 }} variant="secondary" onClick={() => void controller.refresh().catch(() => undefined)}>{t("health.retry")}</Button>
              </section>
            ) : (
              <>
                {pending.length === 0 ? (
                  <section className="pending-quiet" aria-labelledby="pending-heading">
                    <h2 className="section-title" id="pending-heading">{t("pending.title")}</h2>
                    <p className="quiet-empty"><CheckCircle width={16} height={16} aria-hidden="true" />{t("pending.empty")}</p>
                  </section>
                ) : (
                  <section className="pending-panel" aria-labelledby="pending-heading">
                    <div className="pending-panel-head">
                      <WarningCircle width={18} height={18} aria-hidden="true" />
                      <h2 className="section-title" id="pending-heading">{t("pending.title")}</h2>
                      <p className="section-count">{t(pending.length === 1 ? "pending.countOne" : "pending.count", { count: pending.length })}</p>
                    </div>
                    <div className="pending-list">
                      {pending.map((member) => (
                        <article className="pending-row" key={member.nodeId}>
                          <MemberHeading member={member} onOpen={setDetailMember} />
                          <div>
                            <StatusBadge tone="pending" dot>{t("status.pending")}</StatusBadge>
                            <p className="member-secondary">{t("pending.requested", { time: formatRelativeTime(member.creationTime, nowMs, locale) ?? "—" })}</p>
                          </div>
                          <div className="inline-actions">
                            <Button variant="secondary" onClick={() => setRejectMember(member)} disabled={!state.writesEnabled || member.protected || mutationBusy}>{t("pending.reject")}</Button>
                            <Button variant="primary" onClick={() => setApproveMember(member)} disabled={!state.writesEnabled || mutationBusy}>{t("pending.approve")}</Button>
                          </div>
                        </article>
                      ))}
                    </div>
                  </section>
                )}

                <section className="summary-strip metric-row" aria-label={t("summary.title")}>
                  <div className="summary-item"><span className="summary-label">{t("summary.authorized")}</span><strong className="summary-value">{authorized.length}</strong></div>
                  <div className="summary-item"><span className="summary-label"><span className="status-dot" style={{ color: "var(--online)" }} aria-hidden="true" />{t("summary.online")}</span><strong className="summary-value">{counts.online}</strong></div>
                  <div className="summary-item"><span className="summary-label"><span className="status-dot" style={{ color: "var(--ink-faint)" }} aria-hidden="true" />{t("summary.offline")}</span><strong className="summary-value">{counts.offline}</strong></div>
                  <div className="summary-item"><span className="summary-label"><span className="status-dot status-dot-hollow" style={{ color: "var(--ink-faint)" }} aria-hidden="true" />{t("summary.unknown")}</span><strong className="summary-value">{counts.unknown}</strong></div>
                </section>

                <MemberList
                  members={authorized}
                  search={search}
                  status={status}
                  onSearchChange={setSearch}
                  onStatusChange={setStatus}
                  onOpen={setDetailMember}
                  nowMs={nowMs}
                  telemetry={telemetryAvailable}
                  searchInputRef={searchInputRef}
                />
              </>
            )}
          </div>
        </div>
        {activeView === "audit" ? (
          <div className="console-tabpanel" role="tabpanel" id="console-panel-audit" aria-labelledby="console-tab-audit">
            <AuditPanel api={api} memberNames={memberNames} onOpenMember={openMemberById} />
          </div>
        ) : null}
        {activeView === "config" ? (
          <div className="console-tabpanel" role="tabpanel" id="console-panel-config" aria-labelledby="console-tab-config">
            <NetworkConfigPanel api={api} memberNames={memberNames} onOpenMember={openMemberById} onDirtyChange={setConfigDirty} />
          </div>
        ) : null}
        {activeView === "connectivity" ? (
          <div className="console-tabpanel" role="tabpanel" id="console-panel-connectivity" aria-labelledby="console-tab-connectivity">
            <ConnectivityPanel api={api} refreshKey={state.snapshot?.observedAtMs ?? 0} meta={refreshMeta} onOpenMember={openMemberById} />
          </div>
        ) : null}
        {activeView === "notifications" ? (
          <div className="console-tabpanel" role="tabpanel" id="console-panel-notifications" aria-labelledby="console-tab-notifications">
            <NotificationsPanel api={api} onDirtyChange={setNotificationsDirty} />
          </div>
        ) : null}
      </main>

      {approveMember ? (
        <ApproveDialog
          key={approveMember.nodeId}
          member={approveMember}
          usableIpRange={context.usableIpRange}
          busy={mutationBusy}
          onClose={() => setApproveMember(null)}
          onApprove={approve}
        />
      ) : null}
      {rejectMember ? (
        <RejectDialog key={rejectMember.nodeId} member={rejectMember} busy={mutationBusy} onClose={() => setRejectMember(null)} onReject={reject} />
      ) : null}
      {drawerMember ? (
        <MemberDrawer
          key={drawerMember.nodeId}
          api={api}
          member={drawerMember}
          usableIpRange={context.usableIpRange}
          nowMs={nowMs}
          busy={mutationBusy}
          writesEnabled={state.writesEnabled}
          telemetry={telemetryAvailable}
          audit={memberAuditAvailable}
          onClose={() => setDetailMember(null)}
          onUpdate={update}
          onAuthorize={authorize}
          onDeauthorize={deauthorize}
          onDelete={deleteMember}
        />
      ) : null}
      {joinOpen ? <JoinDeviceSheet networkId={networkId} onClose={() => setJoinOpen(false)} /> : null}
      {settingsOpen ? <NetworkSettingsDialog api={api} onClose={() => setSettingsOpen(false)} /> : null}
      {pendingSwitch ? (
        <Modal
          title={t("console.unsavedTitle")}
          onClose={() => setPendingSwitch(null)}
          footer={(
            <>
              <Button variant="secondary" data-autofocus onClick={() => setPendingSwitch(null)}>
                {t("console.unsavedStay")}
              </Button>
              <Button variant="danger" onClick={confirmDiscardAndSwitch}>
                {t("console.unsavedDiscard")}
              </Button>
            </>
          )}
        >
          <p className="modal-description" style={{ margin: 0 }}>{t("console.unsavedDescription")}</p>
        </Modal>
      ) : null}
      {logoutConfirmOpen ? (
        <Modal
          title={t("logout.confirmTitle")}
          onClose={() => { if (!logoutBusy) setLogoutConfirmOpen(false); }}
          footer={(
            <>
              <Button variant="secondary" data-autofocus disabled={logoutBusy} onClick={() => setLogoutConfirmOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" disabled={logoutBusy} onClick={() => void confirmLogout()}>
                {logoutBusy ? <Spinner /> : <LogOut width={18} height={18} aria-hidden="true" />}
                <span>{t("logout.confirmAction")}</span>
              </Button>
            </>
          )}
        >
          <div className="stack" style={{ gap: 10 }}>
            <p className="modal-description" style={{ margin: 0 }}>{t("logout.confirmDescription")}</p>
            {activeDirty ? <p className="console-confirm-note">{t("logout.confirmUnsaved")}</p> : null}
          </div>
        </Modal>
      ) : null}

      <div className="toast-region" aria-live="polite" aria-atomic="true">
        {toast ? <div className="toast" key={toast.id}>{t(toast.key)}</div> : null}
      </div>
    </div>
  );
}
