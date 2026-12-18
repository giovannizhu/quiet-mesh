"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  EditPencil,
  Key,
  LogOut,
  NavArrowDown,
  Plus,
  Refresh,
  Search,
  Trash,
  WarningTriangle,
} from "iconoir-react";
import type {
  AdminNetwork,
  AdminNetworkDirectory,
  DeploymentInfo,
  DiscoveredNetwork,
  IssuedGrant,
  NetworkDeletion,
  PortalApi,
  SetupPurpose,
} from "@/domain/types";
import { createAdminSession, type AdminSession } from "@/controller";
import { normalizeNetworkId } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import {
  CONTROLLER_GUIDE_URL,
  CONTROLLER_TROUBLESHOOTING_URL,
  DOCKER_CREATE_NETWORK_COMMAND,
} from "./controller-guide";
import { describeAdminError } from "./error-copy";
import { Modal } from "./modal";
import { PortalPage } from "./portal-shell";
import { Button, CopyButton, FieldError, PasswordInput, Spinner, StatusBadge } from "./ui";
import { usePortalApi } from "./api-provider";
import { useResource } from "./use-resource";

type AdminDialog =
  | { kind: "add" }
  | { kind: "label"; network: AdminNetwork }
  | { kind: "grant"; network: AdminNetwork; purpose: SetupPurpose }
  | { kind: "toggle"; network: AdminNetwork; enabled: boolean }
  | { kind: "delete"; network: AdminNetwork };

function statusCopy(status: AdminNetwork["status"]): MessageKey {
  if (status === "pending_claim") return "admin.statusPending";
  if (status === "disabled") return "admin.statusDisabled";
  return "admin.statusActive";
}

function AdminError({ error, id }: { error: unknown; id?: string }) {
  const { t } = useI18n();
  if (!error) return null;
  const described = describeAdminError(error);
  return (
    <div className="login-error" id={id} role="alert">
      <WarningTriangle width={18} height={18} aria-hidden="true" />
      <span>{t(described.key)}</span>
    </div>
  );
}

/**
 * What the Registry shows when it has nothing in it, or "none" when it has something to list.
 * - docker-no-network: the Controller answered and hosts no Network yet.
 * - discovery-unavailable: the Controller could not be read; the notice above the Registry,
 *   with its troubleshooting link, is the whole message.
 * - cloudflare-empty: nothing registered on the Cloudflare deployment (or a deployment that
 *   could not be read), with a link to the guide.
 */
type RegistryEmptyState = "docker-no-network" | "discovery-unavailable" | "cloudflare-empty" | "none";

function registryEmptyState(
  directory: Pick<AdminNetworkDirectory, "networks" | "discovered" | "discoveryUnavailable">,
  deployment: DeploymentInfo["deployment"] | null,
): RegistryEmptyState {
  if (directory.networks.length > 0 || directory.discovered.length > 0) return "none";
  if (deployment !== "docker") return "cloudflare-empty";
  return directory.discoveryUnavailable ? "discovery-unavailable" : "docker-no-network";
}

function ControllerGuideLink() {
  const { t } = useI18n();
  return <p><a href={CONTROLLER_GUIDE_URL}>{t("admin.controllerGuide")}</a></p>;
}

function CreateNetworkCommand() {
  const { t } = useI18n();
  return (
    <div className="command-box">
      <code>{DOCKER_CREATE_NETWORK_COMMAND}</code>
      <CopyButton text={DOCKER_CREATE_NETWORK_COMMAND} label={t("admin.copyCreateCommand")} />
    </div>
  );
}

function RegistryEmpty({ state }: { state: Exclude<RegistryEmptyState, "none"> }) {
  const { t } = useI18n();
  switch (state) {
    case "docker-no-network":
      return (
        <div className="directory-empty registry-guidance">
          <p>{t("admin.controllerEmpty")}</p>
          <CreateNetworkCommand />
          <ControllerGuideLink />
        </div>
      );
    case "discovery-unavailable":
      return null;
    case "cloudflare-empty":
      return (
        <div className="directory-empty registry-guidance">
          <p>{t("admin.empty")}</p>
          <ControllerGuideLink />
        </div>
      );
  }
}

type AdminStatusFilter = "all" | AdminNetwork["status"] | "not_enabled";

export function AdminScreen() {
  const { locale, t } = useI18n();
  const api = usePortalApi();
  const [networks, setNetworks] = useState<AdminNetwork[] | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredNetwork[]>([]);
  const [discoveryUnavailable, setDiscoveryUnavailable] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<AdminStatusFilter>("all");
  const [dialog, setDialog] = useState<AdminDialog | null>(null);
  const [issued, setIssued] = useState<IssuedGrant | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // A deleted Network whose backend could not purge its Notification channels.
  const [purgeResidue, setPurgeResidue] = useState<string | null>(null);

  const session = useMemo(() => createAdminSession(api, (href) => window.location.replace(href)), [api]);
  const { data: deployment, settled: deploymentSettled } = useResource(() => api.deploymentInfo(), [api]);
  const dockerDeployment = deployment?.deployment === "docker";
  // ADR-0003: the Docker deployment has one local backend, so there is no backend to rebind.
  const rebindable = !dockerDeployment;

  const show = useCallback((directory: AdminNetworkDirectory) => {
    setNetworks(directory.networks);
    setDiscovered(directory.discovered);
    setDiscoveryUnavailable(directory.discoveryUnavailable);
    setError(null);
  }, []);

  // Null while loading: the empty state depends on the deployment, so wait for it too.
  const emptyState = networks === null || !deploymentSettled
    ? null
    : registryEmptyState({ networks, discovered, discoveryUnavailable }, deployment?.deployment ?? null);

  const load = useCallback(async (): Promise<AdminNetworkDirectory | null> => {
    try {
      await session.start();
      const directory = await session.guard(api.adminNetworks());
      show(directory);
      return directory;
    } catch (reason) {
      setError(reason);
      return null;
    }
  }, [api, session, show]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  const closeDialog = () => {
    setDialog(null);
    setIssued(null);
    setError(null);
  };

  const revoke = async (network: AdminNetwork) => {
    if (!network.activeGrant || busyId) return;
    setBusyId(network.networkId);
    setError(null);
    try {
      await session.guard(api.revokeGrant(network.networkId, network.activeGrant.id, network.revision));
      await load();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusyId(null);
    }
  };

  // Docker deployment: register a Network found on the Controller, then go straight to
  // issuing its claim link, which is the only thing a newly enabled Network needs.
  const enableDiscovered = async (networkId: string) => {
    if (busyId) return;
    setBusyId(networkId);
    setError(null);
    try {
      await session.guard(api.createNetwork({ networkId, privateLabel: null }));
      const directory = await load();
      const network = directory?.networks.find((item) => item.networkId === networkId);
      if (network) setDialog({ kind: "grant", network, purpose: "claim" });
    } catch (reason) {
      setError(reason);
    } finally {
      setBusyId(null);
    }
  };

  const date = (value: number) => new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);

  const normalizedQuery = search.trim().toLowerCase();
  const filteredNetworks = (networks ?? []).filter((network) => {
    if (statusFilter !== "all" && statusFilter !== network.status) return false;
    if (!normalizedQuery) return true;
    return network.networkId.toLowerCase().includes(normalizedQuery)
      || (network.privateLabel ?? "").toLowerCase().includes(normalizedQuery);
  });
  const filteredDiscovered = discovered.filter((network) => {
    if (statusFilter !== "all" && statusFilter !== "not_enabled") return false;
    if (!normalizedQuery) return true;
    return network.networkId.toLowerCase().includes(normalizedQuery);
  });
  const hasFilter = normalizedQuery.length > 0 || statusFilter !== "all";

  return (
    <PortalPage
      labelledBy="admin-title"
      action={(
        <>
          <Link className="quiet-link" href="/admin/audit/">{t("adminAudit.nav")}</Link>
          <Link className="quiet-link" href="/">{t("app.directory")}</Link>
          <Button iconOnly variant="quiet" onClick={() => void session.logout()} aria-label={t("app.logout")}>
            <LogOut width={18} height={18} aria-hidden="true" />
          </Button>
        </>
      )}
    >
      <section className="admin-heading">
        <div>
          <h1 className="directory-title" id="admin-title">{t("admin.title")}</h1>
          <p className="directory-description">{t("admin.description")}</p>
        </div>
        <div className="inline-actions">
          <Button iconOnly variant="quiet" onClick={() => void load()} aria-label={t("app.refresh")}>
            <Refresh width={18} height={18} aria-hidden="true" />
          </Button>
          <Button variant="primary" onClick={() => setDialog({ kind: "add" })}>
            <Plus width={18} height={18} aria-hidden="true" />
            {t("admin.addNetwork")}
          </Button>
        </div>
      </section>

      <AdminError error={error} />
      {purgeResidue ? (
        <div className="login-error" role="alert">
          <WarningTriangle width={18} height={18} aria-hidden="true" />
          <span>{t("admin.deleteNotificationsMayRemain", { networkId: purgeResidue })}</span>
        </div>
      ) : null}
      {discoveryUnavailable ? (
        <div className="login-error" role="status">
          <WarningTriangle width={18} height={18} aria-hidden="true" />
          <span>{t("admin.discoveryUnavailable")}</span>
          <a href={CONTROLLER_TROUBLESHOOTING_URL}>{t("admin.controllerTroubleshooting")}</a>
        </div>
      ) : null}

      <section className="surface admin-registry" aria-busy={emptyState === null}>
        {networks === null || emptyState === null ? (
          <div className="admin-loading"><Spinner label={t("common.loading")} /></div>
        ) : emptyState !== "none" ? (
          <RegistryEmpty state={emptyState} />
        ) : (
          <>
            <div className="toolbar admin-toolbar">
              <label className="input-wrap">
                <span className="sr-only">{t("admin.search")}</span>
                <Search className="input-icon" width={16} height={16} aria-hidden="true" />
                <input
                  className="input input-with-icon"
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t("admin.search")}
                  autoComplete="off"
                />
              </label>
              <label className="select-wrap">
                <span className="sr-only">{t("admin.filter")}</span>
                <select
                  className="select"
                  value={statusFilter}
                  onChange={(event) => setStatusFilter(event.target.value as AdminStatusFilter)}
                  aria-label={t("admin.filter")}
                >
                  <option value="all">{t("admin.filterAll")}</option>
                  <option value="active">{t("admin.statusActive")}</option>
                  <option value="pending_claim">{t("admin.statusPending")}</option>
                  <option value="disabled">{t("admin.statusDisabled")}</option>
                  {discovered.length > 0 ? <option value="not_enabled">{t("admin.statusNotEnabled")}</option> : null}
                </select>
                <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
              </label>
            </div>
            {filteredNetworks.length === 0 && filteredDiscovered.length === 0 ? (
              <div className="admin-no-results">
                <p className="quiet-empty">{t("admin.noResults")}</p>
                {hasFilter ? (
                  <Button variant="secondary" onClick={() => { setSearch(""); setStatusFilter("all"); }}>
                    {t("common.clearFilters")}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="admin-network-list">
                <div className="admin-network-header">
                  <span>{t("admin.colNetwork")}</span>
                  <span>{t("admin.colState")}</span>
                  <span>{t("admin.colActiveLink")}</span>
                  <span className="admin-network-header-actions">{t("admin.colActions")}</span>
                </div>
                {filteredNetworks.map((network) => (
                  <article className="admin-network-row" key={network.networkId}>
                    <div className="admin-network-identity">
                      <p className="member-name">{network.privateLabel || t("app.network")}</p>
                      <p className="mono member-secondary">{network.networkId}</p>
                    </div>
                    <div className="admin-network-state">
                      <StatusBadge tone={network.status === "disabled" ? "offline" : network.status === "active" ? "online" : "pending"}>
                        {t(statusCopy(network.status))}
                      </StatusBadge>
                      <span>{t(network.configured ? "admin.configured" : "admin.unconfigured")}</span>
                      <span>{t(network.verified ? "admin.verified" : "admin.unverified")}</span>
                    </div>
                    <div className="admin-network-grant">
                      {network.activeGrant ? (
                        <>
                          <span className="admin-mobile-label">{t("admin.colActiveLink")}</span>
                          <span>{t("admin.grantExpires", { time: date(network.activeGrant.expiresAt) })}</span>
                          <Button
                            variant="quiet"
                            onClick={() => void revoke(network)}
                            disabled={busyId === network.networkId}
                          >
                            {t("admin.revokeGrant")}
                          </Button>
                        </>
                      ) : (
                        <>
                          <span className="member-secondary admin-grant-dash" aria-hidden="true">—</span>
                          <span className="member-secondary admin-grant-mobile-empty">{t("admin.activeLinkNone")}</span>
                        </>
                      )}
                    </div>
                    <div className="admin-network-actions">
                      <Button iconOnly variant="quiet" onClick={() => setDialog({ kind: "label", network })} aria-label={t("admin.editLabel")}>
                        <EditPencil width={18} height={18} aria-hidden="true" />
                      </Button>
                      {network.status === "pending_claim" ? (
                        <Button variant="secondary" onClick={() => setDialog({ kind: "grant", network, purpose: "claim" })}>
                          {t("admin.issueClaim")}
                        </Button>
                      ) : (
                        <>
                          <Button variant="secondary" onClick={() => setDialog({ kind: "grant", network, purpose: "reset" })}>
                            {t("admin.issueReset")}
                          </Button>
                          {network.status === "active" && rebindable ? (
                            <Button variant="secondary" onClick={() => setDialog({ kind: "grant", network, purpose: "rebind" })}>
                              {t("admin.issueRebind")}
                            </Button>
                          ) : null}
                        </>
                      )}
                      {/* Disabling and deleting sit apart from the routine link actions. */}
                      <span className="admin-danger-group">
                        {network.status === "pending_claim" ? null : (
                          <Button
                            variant="secondary"
                            className={network.status === "disabled" ? undefined : "admin-danger"}
                            onClick={() => setDialog({ kind: "toggle", network, enabled: network.status === "disabled" })}
                          >
                            {t(network.status === "disabled" ? "admin.enable" : "admin.disable")}
                          </Button>
                        )}
                        <Button iconOnly variant="quiet" className="admin-danger" onClick={() => setDialog({ kind: "delete", network })} aria-label={t("admin.deleteNetwork")}>
                          <Trash width={18} height={18} aria-hidden="true" />
                        </Button>
                      </span>
                    </div>
                  </article>
                ))}
                {filteredDiscovered.map((network) => (
                  <article className="admin-network-row" key={network.networkId}>
                    <div className="admin-network-identity">
                      <p className="member-name">{t("app.network")}</p>
                      <p className="mono member-secondary">{network.networkId}</p>
                    </div>
                    <div className="admin-network-state">
                      <StatusBadge tone="offline">{t("admin.statusNotEnabled")}</StatusBadge>
                    </div>
                    <div className="admin-network-grant">
                      <span className="member-secondary admin-grant-dash" aria-hidden="true">—</span>
                      <span className="member-secondary admin-grant-mobile-empty">{t("admin.activeLinkNone")}</span>
                    </div>
                    <div className="admin-network-actions">
                      <Button
                        variant="secondary"
                        onClick={() => void enableDiscovered(network.networkId)}
                        disabled={busyId === network.networkId}
                      >
                        {t("admin.enable")}
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {dialog ? (
        <AdminDialogSurface
          dialog={dialog}
          issued={issued}
          claimable={dockerDeployment}
          api={api}
          guard={session.guard}
          onIssued={setIssued}
          onDeleted={(networkId, deletion) => setPurgeResidue(deletion.notificationsMayRemain ? networkId : null)}
          onClose={closeDialog}
          onCommitted={async () => {
            await load();
            if (dialog.kind !== "grant") closeDialog();
          }}
        />
      ) : null}
    </PortalPage>
  );
}

function AdminDialogSurface({
  dialog,
  issued,
  claimable,
  api,
  guard,
  onIssued,
  onDeleted,
  onClose,
  onCommitted,
}: {
  dialog: AdminDialog;
  issued: IssuedGrant | null;
  // The Docker deployment's Admin often owns the Network too: offer to open the claim page here.
  claimable: boolean;
  api: PortalApi;
  /** Sends the Admin to the login when a request finds the session expired. */
  guard: AdminSession["guard"];
  onIssued: (grant: IssuedGrant) => void;
  onDeleted: (networkId: string, deletion: NetworkDeletion) => void;
  onClose: () => void;
  onCommitted: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [networkId, setNetworkId] = useState("");
  const [label, setLabel] = useState(dialog.kind === "label" ? dialog.network.privateLabel ?? "" : "");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const normalizedNetworkId = normalizeNetworkId(networkId);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (dialog.kind === "add") {
        if (!normalizedNetworkId) throw new Error("invalid-network-id");
        await guard(api.createNetwork({ networkId: normalizedNetworkId, privateLabel: label.trim() || null }));
      } else if (dialog.kind === "label") {
        await guard(api.updateNetwork(dialog.network.networkId, {
          privateLabel: label.trim() || null,
          revision: dialog.network.revision,
        }));
      } else if (dialog.kind === "grant") {
        const grant = await guard(api.issueGrant(dialog.network.networkId, {
          purpose: dialog.purpose,
          adminPassword: password,
          revision: dialog.network.revision,
        }));
        onIssued(grant);
      } else if (dialog.kind === "toggle") {
        await guard(api.setNetworkEnabled(dialog.network.networkId, dialog.enabled, dialog.network.revision));
      } else {
        if (confirmation !== dialog.network.networkId) throw new Error("delete-confirmation");
        const deletion = await guard(api.deleteNetwork(dialog.network.networkId, {
          adminPassword: password,
          confirmation,
          revision: dialog.network.revision,
        }));
        onDeleted(dialog.network.networkId, deletion);
      }
      await onCommitted();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const title = dialog.kind === "add"
    ? t("admin.addNetwork")
    : dialog.kind === "label"
      ? t("admin.editLabel")
      : dialog.kind === "delete"
        ? t("admin.deleteNetwork")
        : dialog.kind === "toggle"
          ? t(dialog.enabled ? "admin.enable" : "admin.disable")
          : t(dialog.purpose === "claim" ? "admin.issueClaim" : dialog.purpose === "reset" ? "admin.issueReset" : "admin.issueRebind");

  if (dialog.kind === "grant" && issued) {
    return (
      <Modal
        onClose={onClose}
        title={t("admin.grantReady")}
        description={t("admin.grantWarning")}
        footer={<Button variant="primary" onClick={onClose}>{t("common.close")}</Button>}
      >
        <div className="command-box grant-url">
          <code>{issued.setupUrl}</code>
          <CopyButton text={issued.setupUrl} label={t("common.copy")} />
        </div>
        {claimable && dialog.purpose === "claim" ? (
          <div className="grant-claim-myself">
            <a className="button button-secondary" href={issued.setupUrl}>{t("admin.claimMyself")}</a>
            <p className="field-hint">{t("admin.claimMyselfHint")}</p>
          </div>
        ) : null}
      </Modal>
    );
  }

  const localError = error instanceof Error && error.message === "invalid-network-id"
    ? "error.networkIdInvalid"
    : error instanceof Error && error.message === "delete-confirmation"
      ? "admin.deleteConfirmationInvalid"
      : null;

  return (
    <Modal
      onClose={onClose}
      title={title}
      description={dialog.kind === "grant" ? t("admin.grantDescription") : dialog.kind === "delete" ? t("admin.deleteDescription") : undefined}
      footer={(
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button variant={dialog.kind === "delete" || (dialog.kind === "toggle" && !dialog.enabled) ? "danger" : "primary"} type="submit" form="admin-network-form" disabled={busy}>
            {busy ? <Spinner /> : dialog.kind === "grant" ? <Key width={18} height={18} aria-hidden="true" /> : null}
            {title}
          </Button>
        </>
      )}
    >
      {localError ? <FieldError id="admin-dialog-error">{t(localError)}</FieldError> : <AdminError id="admin-dialog-error" error={error} />}
      <form id="admin-network-form" className="dialog-form" onSubmit={submit} noValidate>
        {dialog.kind === "add" ? (
          <div className="field">
            <label className="field-label" htmlFor="new-network-id">{t("admin.networkId")}</label>
            <input
              className="input mono"
              id="new-network-id"
              value={networkId}
              onChange={(event) => setNetworkId(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={16}
              required
              aria-invalid={localError === "error.networkIdInvalid" || undefined}
              aria-describedby={localError === "error.networkIdInvalid" ? "admin-dialog-error" : undefined}
              data-autofocus
            />
          </div>
        ) : null}
        {dialog.kind === "add" || dialog.kind === "label" ? (
          <div className="field">
            <label className="field-label" htmlFor="network-private-label">{t("admin.privateLabel")}</label>
            <input
              className="input"
              id="network-private-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              maxLength={64}
              autoComplete="off"
              aria-describedby="network-private-label-hint"
              data-autofocus={dialog.kind === "label" ? true : undefined}
            />
            <p className="field-hint" id="network-private-label-hint">{t("admin.privateLabelHint")}</p>
          </div>
        ) : null}
        {dialog.kind === "grant" || dialog.kind === "delete" ? (
          <div className="field">
            <label className="field-label" htmlFor="admin-reauth-password">{t("admin.reauth")}</label>
            <PasswordInput
              id="admin-reauth-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
              disabled={busy}
              aria-invalid={Boolean(error && !localError) || undefined}
              aria-describedby={error && !localError ? "admin-dialog-error" : undefined}
              data-autofocus
            />
          </div>
        ) : null}
        {dialog.kind === "delete" ? (
          <div className="field">
            <label className="field-label" htmlFor="delete-confirmation">
              {t("admin.deleteConfirmation", { networkId: dialog.network.networkId })}
            </label>
            <input
              className="input mono"
              id="delete-confirmation"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              required
              aria-invalid={localError === "admin.deleteConfirmationInvalid" || undefined}
              aria-describedby={localError === "admin.deleteConfirmationInvalid" ? "admin-dialog-error" : undefined}
            />
          </div>
        ) : null}
        {dialog.kind === "toggle" ? (
          <p className="modal-alert">
            <WarningTriangle width={18} height={18} aria-hidden="true" />
            <span className="mono">{dialog.network.networkId}</span>
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
