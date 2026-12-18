"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { WarningTriangle } from "iconoir-react";
import type { FrontendApi, NetworkConfig } from "@/domain/types";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { NetworkConfigEditor } from "./network-config-editor";
import { Button, Skeleton, Spinner } from "./ui";
import { useResource } from "./use-resource";

const V6_MODES: [keyof NetworkConfig["v6AssignMode"], MessageKey][] = [
  ["zt", "networkConfig.v6Zt"],
  ["6plane", "networkConfig.v66plane"],
  ["rfc4193", "networkConfig.v6Rfc4193"],
];

function Fact({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="config-fact">
      <dt className="detail-label">{label}</dt>
      <dd className={mono ? "mono" : undefined}>{children}</dd>
    </div>
  );
}

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="config-group" aria-labelledby={id}>
      <h2 className="config-group-title" id={id}>{title}</h2>
      {children}
    </section>
  );
}

/** Flow rules, capabilities and tags: the Controller's own JSON, shown as-is and never editable. */
function ReadOnlyJson({ value }: { value: unknown[] }) {
  const { t } = useI18n();
  if (value.length === 0) return <p className="quiet-empty">{t("networkConfig.none")}</p>;
  return <pre className="config-json mono" tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>;
}

function ConfigDetails({ config }: { config: NetworkConfig }) {
  const { t } = useI18n();
  const onOff = (value: boolean) => t(value ? "networkConfig.on" : "networkConfig.off");
  const v6 = V6_MODES.filter(([mode]) => config.v6AssignMode[mode]).map(([, key]) => t(key));
  return (
    <div className="config-groups">
      <Group id="config-general" title={t("networkConfig.general")}>
        <dl className="config-facts">
          <Fact label={t("networkConfig.name")}>{config.name || t("networkConfig.unnamed")}</Fact>
          <Fact label={t("networkConfig.access")}>{t(config.private ? "networkConfig.private" : "networkConfig.public")}</Fact>
          <Fact label={t("networkConfig.v4")}>{onOff(config.v4AssignMode.zt)}</Fact>
          <Fact label={t("networkConfig.v6")}>{v6.length ? v6.join(t("networkConfig.separator")) : t("networkConfig.off")}</Fact>
          <Fact label={t("networkConfig.mtu")} mono>{config.mtu}</Fact>
          <Fact label={t("networkConfig.multicastLimit")} mono>{config.multicastLimit}</Fact>
          <Fact label={t("networkConfig.broadcast")}>{onOff(config.enableBroadcast)}</Fact>
        </dl>
      </Group>

      <Group id="config-routes" title={t("networkConfig.routes")}>
        {config.routes.length === 0 ? <p className="quiet-empty">{t("networkConfig.none")}</p> : (
          <ul className="config-list">
            {config.routes.map((route, index) => (
              <li className="config-row" key={`${route.target}-${index}`}>
                <span className="mono">{route.target}</span>
                <span className="member-secondary">
                  {route.via === null ? t("networkConfig.routeLocal") : t("networkConfig.routeVia", { via: route.via })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group id="config-pools" title={t("networkConfig.pools")}>
        {config.ipAssignmentPools.length === 0 ? <p className="quiet-empty">{t("networkConfig.none")}</p> : (
          <ul className="config-list">
            {config.ipAssignmentPools.map((pool, index) => (
              <li className="config-row" key={`${pool.ipRangeStart}-${index}`}>
                <span className="mono">{pool.ipRangeStart} – {pool.ipRangeEnd}</span>
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group id="config-dns" title={t("networkConfig.dns")}>
        {config.dns === null ? <p className="quiet-empty">{t("networkConfig.notSet")}</p> : (
          <dl className="config-facts">
            <Fact label={t("networkConfig.dnsDomain")} mono>{config.dns.domain || t("networkConfig.notSet")}</Fact>
            <Fact label={t("networkConfig.dnsServers")} mono>
              {config.dns.servers.length ? config.dns.servers.join(", ") : t("networkConfig.notSet")}
            </Fact>
          </dl>
        )}
      </Group>

      <Group id="config-rules" title={t("networkConfig.rules")}>
        <ReadOnlyJson value={config.rules} />
      </Group>
      <Group id="config-capabilities" title={t("networkConfig.capabilities")}>
        <ReadOnlyJson value={config.capabilities} />
      </Group>
      <Group id="config-tags" title={t("networkConfig.tags")}>
        <ReadOnlyJson value={config.tags} />
      </Group>
    </div>
  );
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

export function NetworkConfigPanel({ api, memberNames = NO_NAMES, onOpenMember, onDirtyChange }: {
  api: FrontendApi;
  memberNames?: ReadonlyMap<string, string>;
  onOpenMember?: (nodeId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const { data: snapshot, failed, loading, settled, retry, update } = useResource(() => api.networkConfig(), [api]);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const onDirtyChangeRef = useRef(onDirtyChange);

  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    setDirty(nextDirty);
    onDirtyChangeRef.current?.(nextDirty);
  }, []);

  const reload = () => {
    setEditing(false);
    setSaved(false);
    retry();
  };

  return (
    <section className="surface surface-section" aria-labelledby="network-config-heading" aria-busy={loading}>
      <div className="section-heading">
        <div>
          <h1 className="page-title" id="network-config-heading">{t("networkConfig.title")}</h1>
          <p className="section-count">{t("networkConfig.description")}</p>
        </div>
        {loading && settled ? <Spinner /> : null}
        {editing && dirty ? (
          <span className="config-unsaved" role="status">
            <span className="config-unsaved-dot" aria-hidden="true" />
            <span>{t("networkConfig.unsaved")}</span>
          </span>
        ) : null}
        {snapshot && !editing && !loading ? (
          <Button variant="secondary" onClick={() => { setSaved(false); setEditing(true); }}>{t("networkConfig.edit")}</Button>
        ) : null}
      </div>

      {saved && !editing ? <p className="config-saved" role="status">{t("networkConfig.saved")}</p> : null}

      {!settled ? (
        <div aria-hidden="true"><Skeleton height={120} /><div style={{ height: 12 }} /><Skeleton height={80} /></div>
      ) : failed ? (
        <div className="health-banner health-banner-danger" role="alert">
          <WarningTriangle width={21} height={21} aria-hidden="true" />
          <div className="health-copy"><p className="health-body">{t("networkConfig.error")}</p></div>
          <Button variant="secondary" onClick={retry} disabled={loading}>{t("networkConfig.retry")}</Button>
        </div>
      ) : snapshot && editing ? (
        <NetworkConfigEditor
          api={api}
          snapshot={snapshot}
          memberNames={memberNames}
          onOpenMember={onOpenMember}
          onDirtyChange={handleDirtyChange}
          onSaved={(next) => {
            update(() => next);
            setEditing(false);
            setSaved(true);
          }}
          onCancel={() => setEditing(false)}
          onReload={reload}
        />
      ) : snapshot ? (
        <ConfigDetails config={snapshot.config} />
      ) : null}
    </section>
  );
}
