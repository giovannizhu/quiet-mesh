"use client";

import type { CSSProperties, ReactNode } from "react";
import { InfoCircle, WarningTriangle } from "iconoir-react";
import { connectivityRatio } from "@/domain/selectors";
import type { ConnectivityPeer, ConnectivityRoot, ConnectivitySnapshot, FrontendApi } from "@/domain/types";
import { useI18n } from "@/i18n/provider";
import { Button, Skeleton, Spinner, StatusBadge } from "./ui";
import { useResource } from "./use-resource";

function Ratio({ peers }: { peers: ConnectivityPeer[] }) {
  const { t } = useI18n();
  const ratio = connectivityRatio(peers);
  const share = (count: number, percent: number | null) =>
    t("connectivity.ratioValue", { count, percent: percent === null ? "—" : `${percent}%` });
  return (
    <section className="connectivity-ratio" aria-label={t("connectivity.ratio")}>
      <div className="summary-strip connectivity-summary">
        <div className="summary-item">
          <span className="summary-label">{t("connectivity.online")}</span>
          <strong className="summary-value">{ratio.online}</strong>
        </div>
        <div className="summary-item">
          <span className="summary-label">{t("connectivity.direct")}</span>
          <strong className="summary-value" style={{ color: "var(--online)" }}>{share(ratio.direct, ratio.directPercent)}</strong>
        </div>
        <div className="summary-item">
          <span className="summary-label">{t("connectivity.relayed")}</span>
          <strong className="summary-value" style={{ color: "var(--pending)" }}>{share(ratio.relayed, ratio.relayedPercent)}</strong>
        </div>
      </div>
      {ratio.directPercent !== null ? (
        <div className="connectivity-bar" aria-hidden="true" style={{ "--direct-share": `${ratio.directPercent}%` } as CSSProperties}>
          <span className="connectivity-bar-direct" />
        </div>
      ) : null}
      <p className="member-secondary">{t("connectivity.ratioHint")}</p>
    </section>
  );
}

function latency(value: number | null, t: ReturnType<typeof useI18n>["t"]) {
  return value === null ? t("connectivity.latencyUnknown") : t("connectivity.latency", { ms: value });
}

function version(value: string | null, t: ReturnType<typeof useI18n>["t"]) {
  return value === null ? t("connectivity.versionUnknown") : t("connectivity.version", { version: value });
}

function PeerRow({ peer, onOpenMember }: { peer: ConnectivityPeer; onOpenMember?: (nodeId: string) => void }) {
  const { t } = useI18n();
  const displayName = peer.name || t("members.unnamed");
  return (
    <li className="connectivity-row">
      <div className="identifier">
        <p className="member-name">
          {onOpenMember ? (
            <button type="button" className="member-link" onClick={() => onOpenMember(peer.nodeId)} title={displayName}>
              {displayName}
            </button>
          ) : (
            <span title={displayName}>{displayName}</span>
          )}
        </p>
        <p className="member-secondary mono">{peer.nodeId}</p>
      </div>
      <div className="connectivity-badges">
        {peer.online ? (
          <StatusBadge tone={peer.pathType === "direct" ? "online" : "pending"}>
            {t(peer.pathType === "direct" ? "members.direct" : "members.relayed")}
          </StatusBadge>
        ) : (
          <StatusBadge tone="offline" dot>{t("status.offline")}</StatusBadge>
        )}
      </div>
      <p className="member-secondary connectivity-meta">
        <span className="mono">{latency(peer.latency, t)}</span>
        <span>{version(peer.version, t)}</span>
      </p>
    </li>
  );
}

function RootRow({ root }: { root: ConnectivityRoot }) {
  const { t } = useI18n();
  return (
    <li className="connectivity-row">
      <div className="identifier">
        <p className="member-name">{t(root.role === "planet" ? "connectivity.planet" : "connectivity.moon")}</p>
        <p className="member-secondary mono">{root.nodeId}</p>
      </div>
      <div className="connectivity-badges">
        {root.reachable ? null : <StatusBadge tone="offline" dot>{t("connectivity.unreachable")}</StatusBadge>}
      </div>
      <div className="connectivity-meta">
        {root.endpoints.length === 0 ? (
          <p className="member-secondary">{t("connectivity.noEndpoints")}</p>
        ) : (
          <p className="member-secondary mono connectivity-endpoints">{root.endpoints.join(", ")}</p>
        )}
        <p className="member-secondary">
          <span className="mono">{latency(root.latency, t)}</span>
          <span>{version(root.version, t)}</span>
        </p>
      </div>
    </li>
  );
}

function Details({ snapshot, onOpenMember }: { snapshot: ConnectivitySnapshot; onOpenMember?: (nodeId: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="config-groups">
      {snapshot.peerTelemetry.status === "unavailable" ? (
        <div className="health-banner" role="status">
          <InfoCircle width={21} height={21} aria-hidden="true" />
          <div className="health-copy"><p className="health-body">{t("connectivity.unavailable")}</p></div>
        </div>
      ) : null}
      <Ratio peers={snapshot.peers} />
      <section className="config-group" aria-labelledby="connectivity-members">
        <h2 className="config-group-title" id="connectivity-members">{t("connectivity.members")}</h2>
        <p className="field-hint">{t("connectivity.membersHint")}</p>
        {snapshot.peers.length === 0 ? <p className="quiet-empty">{t("connectivity.membersEmpty")}</p> : (
          <ul className="config-list connectivity-list">
            {snapshot.peers.map((peer) => <PeerRow key={peer.nodeId} peer={peer} onOpenMember={onOpenMember} />)}
          </ul>
        )}
      </section>
      <section className="config-group" aria-labelledby="connectivity-roots">
        <h2 className="config-group-title" id="connectivity-roots">{t("connectivity.roots")}</h2>
        {snapshot.roots.length === 0 ? <p className="quiet-empty">{t("connectivity.rootsEmpty")}</p> : (
          <ul className="config-list connectivity-list">
            {snapshot.roots.map((root) => <RootRow key={root.nodeId} root={root} />)}
          </ul>
        )}
        <p className="member-secondary">{t("connectivity.rootsHint")}</p>
      </section>
    </div>
  );
}

/**
 * Direct / Relayed links of this Network's Members and the Controller's Roots.
 * Reloads whenever `refreshKey` changes, so it follows the member table's refresh,
 * keeping the last result on screen meanwhile.
 */
export function ConnectivityPanel({
  api,
  refreshKey,
  meta,
  onOpenMember,
}: {
  api: FrontendApi;
  refreshKey: number;
  meta?: ReactNode;
  onOpenMember?: (nodeId: string) => void;
}) {
  const { t } = useI18n();
  const { data: snapshot, loading, settled, retry } = useResource(() => api.peers(), [api, refreshKey], { keepStaleOnError: true });

  return (
    <section className="surface surface-section" aria-labelledby="connectivity-heading" aria-busy={loading}>
      <div className="section-heading">
        <div>
          <h1 className="page-title" id="connectivity-heading">{t("connectivity.title")}</h1>
          <p className="section-count">{t("connectivity.description")}</p>
          {meta}
        </div>
        {loading && settled ? <Spinner /> : null}
      </div>

      {!settled ? (
        <div aria-hidden="true"><Skeleton height={72} /><div style={{ height: 12 }} /><Skeleton height={160} /></div>
      ) : !snapshot ? (
        <div className="health-banner health-banner-danger" role="alert">
          <WarningTriangle width={21} height={21} aria-hidden="true" />
          <div className="health-copy"><p className="health-body">{t("connectivity.error")}</p></div>
          <Button variant="secondary" onClick={retry} disabled={loading}>{t("connectivity.retry")}</Button>
        </div>
      ) : (
        <Details snapshot={snapshot} onOpenMember={onOpenMember} />
      )}
    </section>
  );
}
