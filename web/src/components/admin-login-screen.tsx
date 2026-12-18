"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Eye, EyeClosed, WarningTriangle } from "iconoir-react";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { PortalPage } from "./portal-shell";
import { Button, Spinner } from "./ui";
import { usePortalApi } from "./api-provider";

function errorKey(error: unknown): MessageKey {
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;
  if (status === 401) return "login.invalid";
  if (status === 409 && typeof error === "object" && error !== null && "code" in error && error.code === "admin_setup_required") {
    return "adminLogin.setupRequired";
  }
  if (status === 429) return "login.rateLimited";
  if (status >= 500) return "login.unavailable";
  return "login.generic";
}

export function AdminLoginScreen() {
  const { t } = useI18n();
  const api = usePortalApi();
  const passwordRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.adminLogin(password);
      window.location.replace("/admin/");
    } catch (reason) {
      setError(errorKey(reason));
      setSubmitting(false);
      window.requestAnimationFrame(() => passwordRef.current?.focus());
    }
  };

  return (
    <PortalPage
      labelledBy="admin-login-title"
      action={<Link className="quiet-link" href="/">{t("app.backDirectory")}</Link>}
    >
      <section className="login-panel portal-auth-panel">
        <h1 className="page-title" id="admin-login-title">{t("adminLogin.title")}</h1>
        <p className="page-description">{t("adminLogin.description")}</p>

        <form className="login-form" onSubmit={submit} noValidate>
          {error ? (
            <div className="login-error" id="admin-login-error" role="alert">
              <WarningTriangle width={18} height={18} aria-hidden="true" />
              <span>{t(error)}</span>
            </div>
          ) : null}

          <div className="field">
            <label className="field-label" htmlFor="admin-password">{t("adminLogin.password")}</label>
            <div className="password-wrap">
              <input
                ref={passwordRef}
                className="input"
                id="admin-password"
                name="password"
                type={visible ? "text" : "password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
                disabled={submitting}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "admin-login-error admin-password-hint" : "admin-password-hint"}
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
            <p className="field-hint" id="admin-password-hint">{t("login.passwordHint")}</p>
          </div>

          <Button className="login-submit" variant="primary" type="submit" disabled={submitting || password.length === 0}>
            {submitting ? <Spinner /> : null}
            {submitting ? t("login.submitting") : t("adminLogin.submit")}
          </Button>
        </form>
      </section>
    </PortalPage>
  );
}
