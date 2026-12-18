"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { WarningTriangle } from "iconoir-react";
import {
  addConfigRow,
  configDraft,
  configSaveFailure,
  readConfigDraft,
  type ConfigProblem,
  type ConfigProblemCode,
  type ConfigRowDraft,
  type EditableConfigField,
  type FrontendApi,
  type NetworkConfig,
  type NetworkConfigChanges,
  type NetworkConfigDraft,
  type NetworkConfigSnapshot,
} from "@/domain";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { describeApiError } from "./error-copy";
import { Button, FieldError, Spinner } from "./ui";

type Failure =
  | { kind: "conflict" }
  | { kind: "mismatch" }
  | { kind: "other"; key: MessageKey; requestId: string };

const FIELD_LABELS: Record<EditableConfigField, MessageKey> = {
  name: "networkConfig.name",
  v4AssignMode: "networkConfig.v4",
  v6AssignMode: "networkConfig.v6",
  mtu: "networkConfig.mtu",
  multicastLimit: "networkConfig.multicastLimit",
  enableBroadcast: "networkConfig.broadcast",
  routes: "networkConfig.routes",
  ipAssignmentPools: "networkConfig.pools",
  dns: "networkConfig.dns",
};

const V6_MODES: [keyof NetworkConfig["v6AssignMode"], MessageKey][] = [
  ["zt", "networkConfig.v6Zt"],
  ["6plane", "networkConfig.v66plane"],
  ["rfc4193", "networkConfig.v6Rfc4193"],
];

const PROBLEM_COPY: Record<ConfigProblemCode, MessageKey> = {
  invalid_integer: "networkConfig.errorInteger",
  required: "networkConfig.errorRequired",
  dns_incomplete: "networkConfig.errorDnsIncomplete",
  invalid_config_field: "networkConfig.errorInvalid",
  managed_route_removed: "networkConfig.errorManagedRoute",
  pool_outside_routes: "networkConfig.errorPoolOutside",
  members_outside_routes: "networkConfig.errorMembersOutside",
};

function useFormat() {
  const { t } = useI18n();
  const onOff = (value: boolean) => t(value ? "networkConfig.on" : "networkConfig.off");
  return (field: EditableConfigField, config: NetworkConfigChanges): string[] => {
    switch (field) {
      case "name": return [config.name || t("networkConfig.unnamed")];
      case "v4AssignMode": return [onOff(config.v4AssignMode!.zt)];
      case "v6AssignMode": {
        const modes = V6_MODES.filter(([mode]) => config.v6AssignMode![mode]).map(([, key]) => t(key));
        return [modes.length ? modes.join(t("networkConfig.separator")) : t("networkConfig.off")];
      }
      case "mtu": return [String(config.mtu)];
      case "multicastLimit": return [String(config.multicastLimit)];
      case "enableBroadcast": return [onOff(config.enableBroadcast!)];
      case "routes": {
        const routes = config.routes!.map((route) => `${route.target}  ${
          route.via === null ? t("networkConfig.routeLocal") : t("networkConfig.routeVia", { via: route.via })}`);
        return routes.length ? routes : [t("networkConfig.none")];
      }
      case "ipAssignmentPools": {
        const pools = config.ipAssignmentPools!.map((pool) => `${pool.ipRangeStart} – ${pool.ipRangeEnd}`);
        return pools.length ? pools : [t("networkConfig.none")];
      }
      case "dns": return config.dns
        ? [`${t("networkConfig.dnsDomain")}: ${config.dns.domain}`, `${t("networkConfig.dnsServers")}: ${config.dns.servers.join(", ")}`]
        : [t("networkConfig.notSet")];
    }
  };
}

function ProblemText({ problem, memberNames, onOpenMember }: {
  problem: ConfigProblem;
  memberNames: ReadonlyMap<string, string>;
  onOpenMember?: (nodeId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {t(PROBLEM_COPY[problem.code])}
      {problem.members?.length ? (
        <ul className="config-affected">
          {problem.members.map((member) => (
            <li key={member.nodeId}>
              {onOpenMember ? (
                <button type="button" className="config-member-link" onClick={() => onOpenMember(member.nodeId)}>
                  {memberNames.get(member.nodeId) ? <strong>{memberNames.get(member.nodeId)} </strong> : null}
                  <span className="mono">{member.nodeId}</span>
                </button>
              ) : (
                <>
                  {memberNames.get(member.nodeId) ? <strong>{memberNames.get(member.nodeId)} </strong> : null}
                  <span className="mono">{member.nodeId}</span>
                </>
              )}
              {member.ips.length ? <span className="mono"> · {member.ips.join(", ")}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

export function NetworkConfigEditor({
  api,
  snapshot,
  memberNames,
  onOpenMember,
  onDirtyChange,
  onSaved,
  onCancel,
  onReload,
}: {
  api: FrontendApi;
  snapshot: NetworkConfigSnapshot;
  memberNames: ReadonlyMap<string, string>;
  /** Opens a Member's detail drawer; affected Members are plain text without it. */
  onOpenMember?: (nodeId: string) => void;
  /** Reports whether unsaved edits exist; resets to false on save, cancel, reload, or unmount. */
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (snapshot: NetworkConfigSnapshot) => void;
  onCancel: () => void;
  onReload: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const [draft, setDraft] = useState(() => configDraft(snapshot.config));
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [problems, setProblems] = useState<ConfigProblem[]>([]);
  const [failed, setFailed] = useState<Failure | null>(null);
  const [noChanges, setNoChanges] = useState(false);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const reviewRef = useRef<HTMLHeadingElement>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const lastReportedDirtyRef = useRef(false);

  const { values, changed, changes, problems: found } = readConfigDraft(draft, snapshot.config);
  const dirty = changed.length > 0 || found.length > 0;

  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  useEffect(() => {
    if (dirty !== lastReportedDirtyRef.current) {
      lastReportedDirtyRef.current = dirty;
      onDirtyChangeRef.current?.(dirty);
    }
  }, [dirty]);

  useEffect(() => () => {
    if (lastReportedDirtyRef.current) {
      lastReportedDirtyRef.current = false;
      onDirtyChangeRef.current?.(false);
    }
  }, []);

  const clearDirty = () => {
    if (lastReportedDirtyRef.current) {
      lastReportedDirtyRef.current = false;
      onDirtyChangeRef.current?.(false);
    }
  };

  useEffect(() => {
    if (step === "review") reviewRef.current?.focus();
  }, [step]);

  useEffect(() => {
    if (problems.length) formRef.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
  }, [problems]);

  const edit = (next: (current: NetworkConfigDraft) => NetworkConfigDraft) => {
    setDraft(next);
    setNoChanges(false);
  };
  const update = (patch: Partial<NetworkConfigDraft>) => edit((current) => ({ ...current, ...patch }));

  const problemFor = (field: EditableConfigField, index?: number) =>
    problems.find((problem) => problem.field === field && problem.index === index);
  const errorId = (field: EditableConfigField, index?: number) =>
    index === undefined ? `config-error-${field}` : `config-error-${field}-${index}`;
  const invalid = (field: EditableConfigField, index?: number) => {
    const problem = problemFor(field, index);
    return problem ? { "aria-invalid": true, "aria-describedby": errorId(field, index) } : {};
  };
  const errorBelow = (field: EditableConfigField, index?: number) => {
    const problem = problemFor(field, index);
    if (!problem) return null;
    if (problem.members?.length) {
      return (
        <div className="field-error" id={errorId(field, index)} role="alert">
          <ProblemText problem={problem} memberNames={memberNames} onOpenMember={onOpenMember} />
        </div>
      );
    }
    return <FieldError id={errorId(field, index)}><ProblemText problem={problem} memberNames={memberNames} onOpenMember={onOpenMember} /></FieldError>;
  };
  /** A located problem with no place of its own in the form is shown at the top instead. */
  const unplaced = problems.filter((problem) =>
    problem.field === "enableBroadcast" || problem.field === "v4AssignMode"
    || (problem.index !== undefined && problem.field !== "routes" && problem.field !== "ipAssignmentPools"));

  const review = () => {
    setProblems(found);
    setFailed(null);
    if (found.length) return;
    if (changed.length === 0) {
      setNoChanges(true);
      return;
    }
    setStep("review");
  };

  const save = async () => {
    setSaving(true);
    setFailed(null);
    try {
      const next = await api.updateNetworkConfig(snapshot.revision, changes);
      clearDirty();
      onSaved(next);
    } catch (error) {
      const failure = configSaveFailure(error);
      if (failure.kind === "located") {
        setStep("edit");
        setProblems([failure.problem]);
      } else {
        setFailed(failure.kind === "other" ? { kind: "other", ...describeApiError(failure.error) } : failure);
      }
      setSaving(false);
    }
  };

  const cancel = () => {
    clearDirty();
    onCancel();
  };

  const reload = () => {
    clearDirty();
    onReload();
  };

  const banner = failed ? (
    <div className="health-banner health-banner-danger" role="alert">
      <WarningTriangle width={21} height={21} aria-hidden="true" />
      <div className="health-copy">
        {failed.kind === "conflict" ? <p className="health-title">{t("networkConfig.conflictTitle")}</p> : null}
        <p className="health-body">
          {failed.kind === "conflict" ? t("networkConfig.conflict")
            : failed.kind === "mismatch" ? t("networkConfig.mismatch")
              : t(failed.key)}
        </p>
        {failed.kind === "other" && failed.requestId ? <small className="request-id">{t("common.requestId", { requestId: failed.requestId })}</small> : null}
      </div>
      {failed.kind !== "other" ? <Button variant="secondary" onClick={reload}>{t("networkConfig.reload")}</Button> : null}
    </div>
  ) : null;

  if (step === "review") {
    return (
      <section className="config-review" aria-labelledby="config-review-heading">
        <h2 className="config-group-title" id="config-review-heading" tabIndex={-1} ref={reviewRef}>{t("networkConfig.reviewTitle")}</h2>
        <p className="field-hint">{t("networkConfig.reviewHint")}</p>
        <ul className="config-diff">
          {changed.map((field) => (
            <li className="config-diff-row" key={field}>
              <h3 className="config-diff-field">{t(FIELD_LABELS[field])}</h3>
              <div className="config-diff-values">
                <div className="config-diff-before">
                  <span className="detail-label">{t("networkConfig.before")}</span>
                  {format(field, snapshot.config).map((line, index) => <div className="mono" key={index}>{line}</div>)}
                </div>
                <div className="config-diff-after">
                  <span className="detail-label">{t("networkConfig.after")}</span>
                  {format(field, values).map((line, index) => <div className="mono" key={index}>{line}</div>)}
                </div>
              </div>
            </li>
          ))}
        </ul>
        {banner}
        <div className="config-actions">
          <Button variant="secondary" onClick={() => setStep("edit")} disabled={saving}>{t("networkConfig.back")}</Button>
          <Button variant="primary" onClick={() => void save()} disabled={saving || failed?.kind === "conflict"}>
            {saving ? <Spinner /> : null}<span>{t("networkConfig.confirm")}</span>
          </Button>
        </div>
      </section>
    );
  }

  /** `label` is for inputs with no visible label of their own, such as the cells of a route row. */
  const text = (id: string, label: string | null, value: string, onChange: (value: string) => void, extra: Record<string, unknown> = {}, mono = false) => (
    <input
      id={id}
      className={mono ? "input mono" : "input"}
      type="text"
      aria-label={label ?? undefined}
      value={value}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => onChange(event.target.value)}
      {...extra}
    />
  );

  const listRows = (
    field: "routes" | "ipAssignmentPools",
    rows: ConfigRowDraft[],
    columns: [string, string],
    labels: (n: number) => [string, string, string],
    set: (rows: ConfigRowDraft[]) => void,
  ) => {
    const [firstColumn, secondColumn] = columns;
    return rows.length === 0 ? <p className="quiet-empty">{t("networkConfig.none")}</p> : (
      <div className="config-edit-table">
        <div className="config-edit-headers" aria-hidden="true">
          <span className="config-edit-col-label">{firstColumn}</span>
          <span className="config-edit-col-label">{secondColumn}</span>
          <span aria-hidden="true" />
        </div>
        <ul className="config-edit-list">
          {rows.map((entry, index) => {
            const [firstLabel, secondLabel, removeLabel] = labels(index + 1);
            const firstId = `config-${field}-${index}-first`;
            const secondId = `config-${field}-${index}-second`;
            const replace = (patch: Partial<ConfigRowDraft>) => set(rows.map((item) => (item.key === entry.key ? { ...item, ...patch } : item)));
            return (
              <li className="config-edit-row" key={entry.key}>
                <div className="config-edit-cell">
                  <label className="config-edit-mobile-label" htmlFor={firstId}>{firstColumn}</label>
                  {text(firstId, firstLabel, entry.first, (first) => replace({ first }), invalid(field, index), true)}
                </div>
                <div className="config-edit-cell">
                  <label className="config-edit-mobile-label" htmlFor={secondId}>{secondColumn}</label>
                  {text(secondId, secondLabel, entry.second, (second) => replace({ second }), {
                    ...(field === "routes" ? { placeholder: t("networkConfig.routeLocal") } : {}),
                    ...invalid(field, index),
                  }, true)}
                </div>
                <Button
                  variant="quiet"
                  className="config-edit-remove"
                  onClick={() => set(rows.filter((item) => item.key !== entry.key))}
                >
                  {removeLabel}
                </Button>
                {errorBelow(field, index)}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  const group = (field: EditableConfigField, children: ReactNode, hint?: ReactNode) => {
    const headingId = `config-group-${field}`;
    return (
      <section
        role="group"
        className="config-group"
        aria-labelledby={headingId}
        {...(problemFor(field) ? { "aria-describedby": errorId(field) } : {})}
      >
        <h2 className="config-group-title" id={headingId}>{t(FIELD_LABELS[field])}</h2>
        {children}
        {hint}
        {errorBelow(field)}
      </section>
    );
  };

  return (
    <form
      ref={formRef}
      className="config-groups config-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        review();
      }}
    >
      {banner}
      {unplaced.map((problem) => (
        <FieldError key={`${problem.field}-${problem.index}`}>
          {t(FIELD_LABELS[problem.field])}: <ProblemText problem={problem} memberNames={memberNames} onOpenMember={onOpenMember} />
        </FieldError>
      ))}

      <section role="group" className="config-group" aria-labelledby="config-group-general">
        <h2 className="config-group-title" id="config-group-general">{t("networkConfig.general")}</h2>
        <div className="config-fields">
          <div className="field">
            <label className="field-label" htmlFor="config-name">{t("networkConfig.name")}</label>
            {text("config-name", null, draft.name, (name) => update({ name }), invalid("name"))}
            {errorBelow("name")}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="config-mtu">{t("networkConfig.mtu")}</label>
            {text("config-mtu", null, draft.mtu, (mtu) => update({ mtu }), { inputMode: "numeric", ...invalid("mtu") }, true)}
            {errorBelow("mtu")}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="config-multicast">{t("networkConfig.multicastLimit")}</label>
            {text("config-multicast", null, draft.multicastLimit, (multicastLimit) => update({ multicastLimit }),
              { inputMode: "numeric", ...invalid("multicastLimit") }, true)}
            {errorBelow("multicastLimit")}
          </div>
        </div>
        <div className="config-checks">
          <label className="config-check">
            <input type="checkbox" checked={draft.v4} onChange={(event) => update({ v4: event.target.checked })} />
            <span>{t("networkConfig.v4")}</span>
          </label>
          <label className="config-check">
            <input type="checkbox" checked={draft.enableBroadcast} onChange={(event) => update({ enableBroadcast: event.target.checked })} />
            <span>{t("networkConfig.broadcast")}</span>
          </label>
        </div>
        <div
          role="group"
          className="config-subgroup"
          aria-labelledby="config-v6-label"
          {...(problemFor("v6AssignMode") ? { "aria-describedby": errorId("v6AssignMode") } : {})}
        >
          <p className="detail-label config-subgroup-label" id="config-v6-label">{t("networkConfig.v6")}</p>
          <div className="config-checks">
            {V6_MODES.map(([mode, key]) => (
              <label className="config-check" key={mode}>
                <input
                  type="checkbox"
                  checked={draft.v6[mode]}
                  onChange={(event) => update({ v6: { ...draft.v6, [mode]: event.target.checked } })}
                />
                <span>{t(key)}</span>
              </label>
            ))}
          </div>
          <p className="field-hint config-subgroup-hint">{t("networkConfig.v6Hint")}</p>
          {errorBelow("v6AssignMode")}
        </div>
      </section>

      {group("routes", (
        <>
          {listRows(
            "routes",
            draft.routes,
            [t("networkConfig.routeTargetHeader"), t("networkConfig.routeGatewayHeader")],
            (n) => [
              t("networkConfig.routeTarget", { n }),
              t("networkConfig.routeGateway", { n }),
              t("networkConfig.removeRoute", { n }),
            ],
            (routes) => update({ routes }),
          )}
          <div><Button variant="secondary" onClick={() => edit((current) => addConfigRow(current, "routes"))}>{t("networkConfig.addRoute")}</Button></div>
        </>
      ), <p className="field-hint">{t("networkConfig.routeHint")}</p>)}

      {group("ipAssignmentPools", (
        <>
          {listRows(
            "ipAssignmentPools",
            draft.pools,
            [t("networkConfig.poolStartHeader"), t("networkConfig.poolEndHeader")],
            (n) => [
              t("networkConfig.poolStart", { n }),
              t("networkConfig.poolEnd", { n }),
              t("networkConfig.removePool", { n }),
            ],
            (pools) => update({ pools }),
          )}
          <div><Button variant="secondary" onClick={() => edit((current) => addConfigRow(current, "pools"))}>{t("networkConfig.addPool")}</Button></div>
        </>
      ))}

      {group("dns", (
        <div className="config-fields">
          <div className="field">
            <label className="field-label" htmlFor="config-dns-domain">{t("networkConfig.dnsDomainInput")}</label>
            {text("config-dns-domain", null, draft.dnsDomain, (dnsDomain) => update({ dnsDomain }), invalid("dns"), true)}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="config-dns-servers">{t("networkConfig.dnsServersInput")}</label>
            {text("config-dns-servers", null, draft.dnsServers, (dnsServers) => update({ dnsServers }), invalid("dns"), true)}
          </div>
        </div>
      ), <p className="field-hint">{t("networkConfig.dnsHint")}</p>)}

      {noChanges ? <p className="field-hint" role="status">{t("networkConfig.noChanges")}</p> : null}
      <div className="config-actions">
        <Button variant="secondary" onClick={cancel}>{t("networkConfig.cancel")}</Button>
        <Button type="submit" variant="primary">{t("networkConfig.review")}</Button>
      </div>
    </form>
  );
}
