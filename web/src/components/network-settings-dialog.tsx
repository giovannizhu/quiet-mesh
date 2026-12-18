"use client";

import { useRef, useState, type FormEvent } from "react";
import { Key, WarningTriangle } from "iconoir-react";
import { ApiError } from "@/domain";
import type { FrontendApi } from "@/domain/types";
import { validateOwnerPassword } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { Modal } from "./modal";
import { describeApiError } from "./error-copy";
import { Button, PasswordInput, Spinner } from "./ui";
import { usePortalApi } from "./api-provider";
import { useResource } from "./use-resource";

type SettingsMode = "password" | "bearer";

export function NetworkSettingsDialog({
  api,
  onClose,
}: {
  api: FrontendApi;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const portalApi = usePortalApi();
  const { data: deployment } = useResource(() => portalApi.deploymentInfo(), [portalApi]);
  // ADR-0003: the Docker deployment uses its own Controller, so there is no BFF bearer to rotate.
  const canRotateBearer = deployment?.deployment !== "docker";
  const [chosenMode, setMode] = useState<SettingsMode>("password");
  const mode = canRotateBearer ? chosenMode : "password";
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [bearer, setBearer] = useState("");
  const newPasswordRef = useRef<HTMLInputElement>(null);
  const confirmPasswordRef = useRef<HTMLInputElement>(null);
  const bearerRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [success, setSuccess] = useState<MessageKey | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setSuccess(null);
    if (mode === "password") {
      if (!validateOwnerPassword(newPassword)) {
        setError("error.passwordPolicy");
        newPasswordRef.current?.focus();
        return;
      }
      if (newPassword !== confirmation) {
        setError("setup.passwordMismatch");
        confirmPasswordRef.current?.focus();
        return;
      }
    } else if (bearer.length === 0) {
      setError("error.validation");
      bearerRef.current?.focus();
      return;
    }

    setBusy(true);
    try {
      if (mode === "password") {
        await api.changePassword(currentPassword, newPassword);
        setSuccess("settings.passwordChanged");
        setNewPassword("");
        setConfirmation("");
      } else {
        await api.rotateBearer(currentPassword, bearer);
        setSuccess("settings.bearerChanged");
        setBearer("");
      }
      setCurrentPassword("");
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 401
        ? "login.invalid"
        : describeApiError(caught).key);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      onClose={onClose}
      title={t("settings.title")}
      description={t(canRotateBearer ? "settings.description" : "settings.descriptionPasswordOnly")}
      footer={(
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>{t("common.close")}</Button>
          <Button variant="primary" type="submit" form="network-settings-form" disabled={busy}>
            {busy ? <Spinner /> : <Key width={18} height={18} aria-hidden="true" />}
            {t(mode === "password" ? "settings.changePassword" : "settings.rotateBearer")}
          </Button>
        </>
      )}
    >
      {canRotateBearer ? (
        <div className="settings-switch" role="group" aria-label={t("settings.title")}>
          <Button
            variant={mode === "password" ? "primary" : "quiet"}
            aria-pressed={mode === "password"}
            onClick={() => {
              setMode("password");
              setError(null);
              setSuccess(null);
            }}
          >
            {t("settings.changePassword")}
          </Button>
          <Button
            variant={mode === "bearer" ? "primary" : "quiet"}
            aria-pressed={mode === "bearer"}
            onClick={() => {
              setMode("bearer");
              setError(null);
              setSuccess(null);
            }}
          >
            {t("settings.rotateBearer")}
          </Button>
        </div>
      ) : null}

      {error ? (
        <div className="login-error" id="settings-error" role="alert">
          <WarningTriangle width={18} height={18} aria-hidden="true" />
          <span>{t(error)}</span>
        </div>
      ) : null}
      <p className="settings-success" aria-live="polite">{success ? t(success) : ""}</p>

      <form id="network-settings-form" className="dialog-form" onSubmit={submit} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="settings-current-password">{t("settings.currentPassword")}</label>
          <PasswordInput
            id="settings-current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            autoComplete="current-password"
            required
            disabled={busy}
            aria-invalid={error === "login.invalid" || undefined}
            aria-describedby={error === "login.invalid" ? "settings-error" : undefined}
            data-autofocus
          />
        </div>
        {mode === "password" ? (
          <>
            <div className="field">
              <label className="field-label" htmlFor="settings-new-password">{t("settings.newPassword")}</label>
              <PasswordInput
                ref={newPasswordRef}
                id="settings-new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                required
                disabled={busy}
                aria-invalid={error === "error.passwordPolicy" || undefined}
                aria-describedby={error === "error.passwordPolicy" ? "settings-error settings-password-hint" : "settings-password-hint"}
              />
              <p className="field-hint" id="settings-password-hint">{t("setup.passwordHint")}</p>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="settings-confirm-password">{t("settings.confirmPassword")}</label>
              <PasswordInput
                ref={confirmPasswordRef}
                id="settings-confirm-password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="new-password"
                required
                disabled={busy}
                aria-invalid={error === "setup.passwordMismatch" || undefined}
                aria-describedby={error === "setup.passwordMismatch" ? "settings-error" : undefined}
              />
            </div>
          </>
        ) : (
          <div className="field">
            <label className="field-label" htmlFor="settings-bearer">{t("settings.newBearer")}</label>
            <PasswordInput
              ref={bearerRef}
              className="input mono"
              id="settings-bearer"
              value={bearer}
              onChange={(event) => setBearer(event.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              required
              disabled={busy}
              aria-invalid={error === "error.validation" || undefined}
              aria-describedby={error === "error.validation" ? "settings-error" : undefined}
            />
          </div>
        )}
      </form>
    </Modal>
  );
}
