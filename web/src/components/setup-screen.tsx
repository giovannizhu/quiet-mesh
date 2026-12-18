"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { WarningTriangle } from "iconoir-react";
import { networkHref } from "@/domain/routes";
import { ApiError, type SetupInspection } from "@/domain/types";
import { normalizeCanonicalOrigin, validateOwnerPassword } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { PortalPage } from "./portal-shell";
import { Button, PasswordInput, Spinner } from "./ui";
import { usePortalApi } from "./api-provider";

function setupToken(): string | null {
  const fragment = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const token = new URLSearchParams(fragment).get("token");
  window.history.replaceState(null, "", "/setup/");
  return token && token.length <= 256 ? token : null;
}

export function setupInspectionErrorKey(error: unknown): MessageKey {
  if (!(error instanceof ApiError)) return "setup.unavailable";
  if (error.status === 429) return "setup.rateLimited";
  if (error.status === 0 || error.status >= 500) return "setup.unavailable";
  return "setup.invalid";
}

export function setupSubmissionErrorKey(error: unknown): MessageKey {
  if (!(error instanceof ApiError)) return "setup.unavailable";
  if (error.status === 401) return "setup.invalidCredentials";
  if (error.status === 429) return "setup.rateLimited";
  if (error.status === 0 || error.status >= 500) return "setup.unavailable";
  if (error.status === 400 || error.status === 422) return "error.validation";
  if (error.status === 404 || error.status === 409 || error.status === 410) return "setup.invalid";
  return "error.unknown";
}

export function SetupScreen() {
  const { t } = useI18n();
  const api = usePortalApi();
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const confirmFieldRef = useRef<HTMLInputElement>(null);
  const originFieldRef = useRef<HTMLInputElement>(null);
  const bearerFieldRef = useRef<HTMLInputElement>(null);
  const [token, setToken] = useState<string | null>(null);
  const [inspection, setInspection] = useState<SetupInspection | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [origin, setOrigin] = useState("");
  const [bearer, setBearer] = useState("");
  // Set after a claim whose purge of leftover notification config could not be confirmed.
  const [purgeResidue, setPurgeResidue] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      const value = setupToken();
      setToken(value);
      if (!value) {
        setError("setup.invalid");
        setLoading(false);
        return;
      }
      void api.inspectSetup(value)
        .then((next) => {
          if (active) setInspection(next);
        })
        .catch((reason) => {
          if (active) setError(setupInspectionErrorKey(reason));
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [api]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || !inspection || submitting) return;
    setError(null);

    if (inspection.purpose !== "rebind") {
      if (!validateOwnerPassword(password)) {
        setError("error.passwordPolicy");
        firstFieldRef.current?.focus();
        return;
      }
      if (password !== confirmation) {
        setError("setup.passwordMismatch");
        confirmFieldRef.current?.focus();
        return;
      }
    }

    const normalizedOrigin = inspection.preloaded || inspection.purpose === "reset"
      ? null
      : normalizeCanonicalOrigin(origin);
    if (inspection.purpose !== "reset" && !inspection.preloaded && !normalizedOrigin) {
      setError("error.originInvalid");
      originFieldRef.current?.focus();
      return;
    }
    if (inspection.purpose !== "reset" && !inspection.preloaded && bearer.length === 0) {
      setError("error.validation");
      bearerFieldRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const session = inspection.purpose === "claim"
        ? await api.claimSetup({
            token,
            password,
            ...(inspection.preloaded ? {} : { upstreamOrigin: normalizedOrigin!, bffBearer: bearer }),
          })
        : inspection.purpose === "reset"
          ? await api.resetSetup({ token, password })
          : await api.rebindSetup({
              token,
              currentPassword,
              upstreamOrigin: normalizedOrigin!,
              bffBearer: bearer,
            });
      if (!session.context) throw new Error("missing-context");
      if ("notificationsMayRemain" in session && session.notificationsMayRemain) {
        setPurgeResidue(session.context.networkId);
        setSubmitting(false);
        return;
      }
      window.location.replace(networkHref(session.context.networkId));
    } catch (reason) {
      setError(setupSubmissionErrorKey(reason));
      setSubmitting(false);
    }
  };

  const titleKey: MessageKey = inspection?.purpose === "reset"
    ? "setup.resetTitle"
    : inspection?.purpose === "rebind"
      ? "setup.rebindTitle"
      : "setup.claimTitle";
  const descriptionKey: MessageKey = inspection?.purpose === "reset"
    ? "setup.resetDescription"
    : inspection?.purpose === "rebind"
      ? "setup.rebindDescription"
      : "setup.claimDescription";
  const submitKey: MessageKey = inspection?.purpose === "reset"
    ? "setup.submitReset"
    : inspection?.purpose === "rebind"
      ? "setup.submitRebind"
      : "setup.submitClaim";

  return (
    <PortalPage
      labelledBy="setup-title"
      action={<Link className="quiet-link" href="/">{t("app.backDirectory")}</Link>}
    >
      <section className="login-panel setup-panel">
        {loading ? (
          <div className="auth-loading" role="status">
            <Spinner />
            <span>{t("setup.loading")}</span>
          </div>
        ) : !inspection ? (
          <>
            <h1 className="page-title" id="setup-title">{t(error ?? "setup.invalid")}</h1>
            <div className="login-error" role="alert">
              <WarningTriangle width={18} height={18} aria-hidden="true" />
              <span>{t(error ?? "setup.invalid")}</span>
            </div>
          </>
        ) : purgeResidue ? (
          <>
            <p className="eyebrow">{t("setup.maskedNetwork", { network: inspection.maskedNetworkId })}</p>
            <h1 className="page-title" id="setup-title">{t("setup.claimed")}</h1>
            <div className="login-error" role="alert">
              <WarningTriangle width={18} height={18} aria-hidden="true" />
              <span>{t("setup.claimNotificationsMayRemain")}</span>
            </div>
            <a className="button button-primary login-submit" href={networkHref(purgeResidue)}>{t("setup.continueToNetwork")}</a>
          </>
        ) : (
          <>
            <p className="eyebrow">{t("setup.maskedNetwork", { network: inspection.maskedNetworkId })}</p>
            <h1 className="page-title" id="setup-title">{t(titleKey)}</h1>
            <p className="page-description">{t(descriptionKey)}</p>

            <form className="login-form setup-form" onSubmit={submit} noValidate>
              {error ? (
                <div className="login-error" id="setup-error" role="alert">
                  <WarningTriangle width={18} height={18} aria-hidden="true" />
                  <span>{t(error)}</span>
                </div>
              ) : null}

              {inspection.purpose === "rebind" ? (
                <div className="field">
                  <label className="field-label" htmlFor="setup-current-password">{t("setup.currentPassword")}</label>
                  <PasswordInput
                    ref={firstFieldRef}
                    id="setup-current-password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    autoComplete="current-password"
                    required
                    disabled={submitting}
                    aria-invalid={error === "setup.invalidCredentials" || undefined}
                    aria-describedby={error === "setup.invalidCredentials" ? "setup-error" : undefined}
                    data-autofocus
                  />
                </div>
              ) : (
                <>
                  <div className="field">
                    <label className="field-label" htmlFor="setup-owner-password">{t("setup.ownerPassword")}</label>
                    <PasswordInput
                      ref={firstFieldRef}
                      id="setup-owner-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="new-password"
                      required
                      disabled={submitting}
                      aria-invalid={error === "error.passwordPolicy" || undefined}
                      aria-describedby={error === "error.passwordPolicy" ? "setup-error setup-password-hint" : "setup-password-hint"}
                      data-autofocus
                    />
                    <p className="field-hint" id="setup-password-hint">{t("setup.passwordHint")}</p>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="setup-confirm-password">{t("setup.confirmPassword")}</label>
                    <PasswordInput
                      ref={confirmFieldRef}
                      id="setup-confirm-password"
                      value={confirmation}
                      onChange={(event) => setConfirmation(event.target.value)}
                      autoComplete="new-password"
                      required
                      disabled={submitting}
                      aria-invalid={error === "setup.passwordMismatch" || undefined}
                      aria-describedby={error === "setup.passwordMismatch" ? "setup-error" : undefined}
                    />
                  </div>
                </>
              )}

              {inspection.purpose !== "reset" && !inspection.preloaded ? (
                <>
                  <div className="field">
                    <label className="field-label" htmlFor="setup-origin">{t("setup.origin")}</label>
                    <input
                      ref={originFieldRef}
                      className="input mono"
                      id="setup-origin"
                      type="url"
                      value={origin}
                      onChange={(event) => setOrigin(event.target.value)}
                      autoComplete="url"
                      spellCheck={false}
                      required
                      disabled={submitting}
                      aria-invalid={error === "error.originInvalid" || undefined}
                      aria-describedby={error === "error.originInvalid" ? "setup-error setup-origin-hint" : "setup-origin-hint"}
                    />
                    <p className="field-hint" id="setup-origin-hint">{t("setup.originHint")}</p>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="setup-bearer">{t("setup.bearer")}</label>
                    <PasswordInput
                      ref={bearerFieldRef}
                      className="input mono"
                      id="setup-bearer"
                      value={bearer}
                      onChange={(event) => setBearer(event.target.value)}
                      autoComplete="new-password"
                      spellCheck={false}
                      required
                      disabled={submitting}
                      aria-invalid={error === "error.validation" || error === "setup.invalidCredentials" || undefined}
                      aria-describedby={error === "error.validation" || error === "setup.invalidCredentials" ? "setup-error setup-bearer-hint" : "setup-bearer-hint"}
                    />
                    <p className="field-hint" id="setup-bearer-hint">{t("setup.bearerHint")}</p>
                  </div>
                </>
              ) : null}

              <Button className="login-submit" variant="primary" type="submit" disabled={submitting}>
                {submitting ? <Spinner /> : null}
                {submitting ? t("login.submitting") : t(submitKey)}
              </Button>
            </form>
          </>
        )}
      </section>
    </PortalPage>
  );
}
