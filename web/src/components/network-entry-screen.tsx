"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Eye, EyeClosed, WarningTriangle } from "iconoir-react";
import { networkHref } from "@/domain/routes";
import { ApiError, type NetworkContext } from "@/domain/types";
import { normalizeNetworkId, validatePublicRef } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { ConsoleScreen } from "./console-screen";
import { PortalPage } from "./portal-shell";
import { Button, Spinner } from "./ui";
import { usePortalApi, useFrontendApiFactory } from "./api-provider";

type EntryMode = "access" | "network";

export function networkEntryErrorKey(error: unknown): MessageKey {
  if (!(error instanceof ApiError)) return "networkLogin.unavailable";
  if (error.status === 401 || error.status === 404) return "networkLogin.notFound";
  if (error.status === 429) return "login.rateLimited";
  if (error.status === 0 || error.status >= 500) return "networkLogin.unavailable";
  return "login.generic";
}

function routeValue(mode: EntryMode): string | null {
  const url = new URL(window.location.href);
  const query = url.searchParams.get(mode === "network" ? "id" : "ref");
  if (query) return query;
  const parts = url.pathname.split("/").filter(Boolean);
  return parts[0] === mode && parts.length === 2 ? parts[1]! : null;
}

export function NetworkEntryScreen({ mode }: { mode: EntryMode }) {
  const { t } = useI18n();
  const portalApi = usePortalApi();
  const frontendApi = useFrontendApiFactory();
  const passwordRef = useRef<HTMLInputElement>(null);
  const [routeId, setRouteId] = useState<string | null>(null);
  const [maskedId, setMaskedId] = useState<string | null>(null);
  const [context, setContext] = useState<NetworkContext | null>(null);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      const value = routeValue(mode);
      setRouteId(value);
      if (!value) {
        setChecking(false);
        setError("networkLogin.notFound");
        return;
      }

      if (mode === "access") {
        if (!validatePublicRef(value)) {
          setChecking(false);
          setError("networkLogin.notFound");
          return;
        }
        void portalApi.publicNetworks()
          .then((directory) => {
            if (!active) return;
            const network = directory.networks.find((candidate) => candidate.publicRef === value);
            if (!network) setError("networkLogin.notFound");
            else setMaskedId(network.maskedNetworkId);
          })
          .catch((reason) => {
            if (active) setError(networkEntryErrorKey(reason));
          })
          .finally(() => {
            if (active) setChecking(false);
          });
        return;
      }

      const networkId = normalizeNetworkId(value);
      if (!networkId) {
        setChecking(false);
        setError("networkLogin.notFound");
        return;
      }
      setRouteId(networkId);
      const api = frontendApi(networkId);
      void api.session()
        .then((session) => {
          if (active && session.authenticated && session.context) setContext(session.context);
        })
        .catch((reason) => {
          if (active && (!(reason instanceof ApiError) || reason.status !== 401)) {
            setError(networkEntryErrorKey(reason));
          }
        })
        .finally(() => {
          if (active) setChecking(false);
        });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [mode, portalApi, frontendApi]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!routeId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const session = mode === "access"
        ? await portalApi.loginByPublicRef(routeId, password)
        : await frontendApi(routeId).login(password);
      if (!session.context) throw new Error("missing-context");
      if (mode === "access") {
        window.location.replace(networkHref(session.context.networkId));
        return;
      }
      setContext(session.context);
      setSubmitting(false);
    } catch (reason) {
      setError(networkEntryErrorKey(reason));
      setSubmitting(false);
      window.requestAnimationFrame(() => passwordRef.current?.focus());
    }
  };

  if (context) return <ConsoleScreen networkId={context.networkId} context={context} />;

  return (
    <PortalPage
      labelledBy="network-login-title"
      action={<Link className="quiet-link" href="/">{t("app.backDirectory")}</Link>}
    >
      <section className="login-panel portal-auth-panel">
        <p className="eyebrow">{t("networkLogin.eyebrow")}</p>
        <h1 className="page-title" id="network-login-title">{t("networkLogin.title")}</h1>
        <p className="page-description">{t("networkLogin.description")}</p>
        {mode === "access" && maskedId ? <p className="network-login-id mono">{maskedId}</p> : null}
        {mode === "network" && routeId ? <p className="network-login-id mono">{routeId}</p> : null}

        {checking ? (
          <div className="auth-loading" role="status">
            <Spinner />
            <span>{t("common.loading")}</span>
          </div>
        ) : (
          <form className="login-form" onSubmit={submit} noValidate>
            {error ? (
              <div className="login-error" id="network-login-error" role="alert">
                <WarningTriangle width={18} height={18} aria-hidden="true" />
                <span>{t(error)}</span>
              </div>
            ) : null}
            <div className="field">
              <label className="field-label" htmlFor="network-password">{t("networkLogin.password")}</label>
              <div className="password-wrap">
                <input
                  ref={passwordRef}
                  className="input"
                  id="network-password"
                  name="password"
                  type={visible ? "text" : "password"}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                  required
                  disabled={submitting || !routeId}
                  aria-invalid={error === "networkLogin.notFound"}
                  aria-describedby={error ? "network-login-error network-password-hint" : "network-password-hint"}
                  data-autofocus
                />
                <Button
                  className="password-toggle"
                  iconOnly
                  variant="quiet"
                  onClick={() => setVisible((current) => !current)}
                  aria-label={visible ? t("login.hidePassword") : t("login.showPassword")}
                  aria-pressed={visible}
                  disabled={submitting}
                >
                  {visible
                    ? <EyeClosed width={19} height={19} aria-hidden="true" />
                    : <Eye width={19} height={19} aria-hidden="true" />}
                </Button>
              </div>
              <p className="field-hint" id="network-password-hint">{t("networkLogin.passwordHint")}</p>
            </div>
            <Button className="login-submit" variant="primary" type="submit" disabled={submitting || password.length === 0 || !routeId}>
              {submitting ? <Spinner /> : null}
              {submitting ? t("login.submitting") : t("networkLogin.submit")}
            </Button>
          </form>
        )}
      </section>
    </PortalPage>
  );
}
