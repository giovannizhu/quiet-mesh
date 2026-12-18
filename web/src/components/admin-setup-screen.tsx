"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { WarningTriangle } from "iconoir-react";
import { ApiError } from "@/domain/types";
import { validateOwnerPassword } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { PortalPage } from "./portal-shell";
import { Button, Spinner } from "./ui";
import { usePortalApi } from "./api-provider";

// The Docker deployment's first run: the one-time Admin Setup link from the container logs
// lands here to choose the Administrator password.

function adminSetupToken(): string | null {
  const fragment = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const token = new URLSearchParams(fragment).get("token");
  window.history.replaceState(null, "", "/admin/setup/");
  return token && token.length <= 256 ? token : null;
}

function submissionErrorKey(error: unknown): MessageKey {
  if (!(error instanceof ApiError)) return "adminSetup.unavailable";
  if (error.status === 429) return "setup.rateLimited";
  if (error.status === 400) return "error.passwordPolicy";
  if (error.status === 0 || error.status >= 500) return "adminSetup.unavailable";
  return "adminSetup.invalid";
}

export function AdminSetupScreen() {
  const { t } = useI18n();
  const api = usePortalApi();
  const passwordRef = useRef<HTMLInputElement>(null);
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const value = adminSetupToken();
      setToken(value);
      if (!value) setError("adminSetup.invalid");
      setReady(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || submitting) return;
    setError(null);
    if (!validateOwnerPassword(password)) {
      setError("error.passwordPolicy");
      passwordRef.current?.focus();
      return;
    }
    if (password !== confirmation) {
      setError("setup.passwordMismatch");
      passwordRef.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      await api.adminSetup({ token, password });
      window.location.replace("/admin/");
    } catch (reason) {
      setError(submissionErrorKey(reason));
      setSubmitting(false);
    }
  };

  return (
    <PortalPage
      labelledBy="admin-setup-title"
      action={<Link className="quiet-link" href="/admin/login/">{t("adminLogin.title")}</Link>}
    >
      <section className="login-panel portal-auth-panel">
        <h1 className="page-title" id="admin-setup-title">{t("adminSetup.title")}</h1>
        <p className="page-description">{t("adminSetup.description")}</p>

        {!ready ? (
          <div className="auth-loading" role="status">
            <Spinner />
          </div>
        ) : !token ? (
          <div className="login-error" role="alert">
            <WarningTriangle width={18} height={18} aria-hidden="true" />
            <span>{t("adminSetup.invalid")}</span>
          </div>
        ) : (
          <form className="login-form setup-form" onSubmit={submit} noValidate>
            {error ? (
              <div className="login-error" id="admin-setup-error" role="alert">
                <WarningTriangle width={18} height={18} aria-hidden="true" />
                <span>{t(error)}</span>
              </div>
            ) : null}
            <div className="field">
              <label className="field-label" htmlFor="admin-setup-password">{t("adminLogin.password")}</label>
              <input
                ref={passwordRef}
                className="input"
                id="admin-setup-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="new-password"
                required
                disabled={submitting}
                aria-describedby="admin-setup-hint"
                data-autofocus
              />
              <p className="field-hint" id="admin-setup-hint">{t("setup.passwordHint")}</p>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="admin-setup-confirm">{t("adminSetup.confirm")}</label>
              <input
                className="input"
                id="admin-setup-confirm"
                type="password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="new-password"
                required
                disabled={submitting}
              />
            </div>
            <Button className="login-submit" variant="primary" type="submit" disabled={submitting}>
              {submitting ? <Spinner /> : null}
              {t("adminSetup.submit")}
            </Button>
          </form>
        )}
      </section>
    </PortalPage>
  );
}
