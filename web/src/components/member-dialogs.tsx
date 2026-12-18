"use client";

import { useState, type FormEvent } from "react";
import { CheckCircle, ShieldCheck, Trash, WarningTriangle } from "iconoir-react";
import {
  memberDraft,
  readMemberDraft,
  type IpRange,
  type Member,
  type MemberDraft,
  type MemberPatch,
} from "@/domain";
import { useI18n } from "@/i18n/provider";
import { describeApiError } from "./error-copy";
import { Modal } from "./modal";
import { Button, CopyButton, FieldError, Spinner } from "./ui";

export function useDialogError() {
  const [error, setError] = useState<unknown>(null);
  const clear = () => setError(null);
  return { error, setError, clear };
}

export function ErrorBlock({ error }: { error: unknown }) {
  const { t } = useI18n();
  if (!error) return null;
  const described = describeApiError(error);
  return (
    <div className="login-error" role="alert">
      <WarningTriangle width={18} height={18} aria-hidden="true" />
      <span>
        {t(described.key)}
        {described.requestId ? <small className="request-id">{t("common.requestId", { requestId: described.requestId })}</small> : null}
      </span>
    </div>
  );
}

/** The rename / fixed-IP form state shared by the approve dialog and the drawer; errors show once touched. */
export function useMemberDraft(member: Member, usableIpRange: IpRange) {
  const [draft, setDraft] = useState<MemberDraft>(() => memberDraft(member));
  const [touched, setTouched] = useState(false);
  const reading = readMemberDraft(member, draft, usableIpRange);
  return {
    ...draft,
    setName: (name: string) => setDraft((current) => ({ ...current, name })),
    setIp: (ip: string) => setDraft((current) => ({ ...current, ip })),
    setTouched,
    reading,
    nameError: touched && reading.errors.name ? (`error.${reading.errors.name}` as const) : null,
    ipError: touched && reading.errors.ip ? (`error.${reading.errors.ip}` as const) : null,
  };
}

type ApproveDialogProps = {
  member: Member;
  usableIpRange: IpRange;
  busy: boolean;
  onClose: () => void;
  onApprove: (nodeId: string, patch: MemberPatch) => Promise<void>;
};

export function ApproveDialog({ member, usableIpRange, busy, onClose, onApprove }: ApproveDialogProps) {
  const { t } = useI18n();
  const { name, ip, setName, setIp, setTouched, reading, nameError, ipError } = useMemberDraft(member, usableIpRange);
  const { error, setError, clear } = useDialogError();

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTouched(true);
    if (!reading.valid) return;
    try {
      clear();
      await onApprove(member.nodeId, reading.patch);
      onClose();
    } catch (reason) {
      setError(reason);
    }
  };

  return (
    <Modal
      onClose={onClose}
      title={t("pending.approveTitle")}
      description={t("pending.approveBody")}
      footer={(
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form="approve-member-form" disabled={busy}>
            {busy ? <Spinner /> : <CheckCircle width={18} height={18} aria-hidden="true" />}
            {t("pending.approve")}
          </Button>
        </>
      )}
    >
      <ErrorBlock error={error} />
      {member.protected ? (
        <div className="modal-alert"><ShieldCheck width={18} height={18} aria-hidden="true" /><span>{t("manage.protected")}</span></div>
      ) : null}
      <form id="approve-member-form" onSubmit={onSubmit} noValidate>
        <div className="field">
          <div className="field-label-row"><label className="field-label" htmlFor="approve-name">{t("manage.name")}</label><span className="field-hint">{t("common.optional")}</span></div>
          <input
            className="input"
            id="approve-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => setTouched(true)}
            disabled={busy}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? "approve-name-error" : "approve-name-hint"}
            data-autofocus
          />
          {nameError ? <FieldError id="approve-name-error">{t(nameError)}</FieldError> : <p className="field-hint" id="approve-name-hint">{t("manage.nameHint")}</p>}
        </div>
        {!member.protected ? (
          <div className="field">
            <div className="field-label-row"><label className="field-label" htmlFor="approve-ip">{t("manage.ip")}</label><span className="field-hint">{t("common.optional")}</span></div>
            <input
              className="input mono"
              id="approve-ip"
              value={ip}
              onChange={(event) => setIp(event.target.value)}
              onBlur={() => setTouched(true)}
              inputMode="decimal"
              autoComplete="off"
              disabled={busy}
              aria-invalid={Boolean(ipError)}
              aria-describedby={ipError ? "approve-ip-error" : "approve-ip-hint"}
            />
            {ipError
              ? <FieldError id="approve-ip-error">{t(ipError, { first: usableIpRange.first, last: usableIpRange.last })}</FieldError>
              : <p className="field-hint" id="approve-ip-hint">{t("manage.ipHint", { first: usableIpRange.first, last: usableIpRange.last })}</p>}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

type RejectDialogProps = {
  member: Member;
  busy: boolean;
  onClose: () => void;
  onReject: (nodeId: string) => Promise<void>;
};

export function RejectDialog({ member, busy, onClose, onReject }: RejectDialogProps) {
  const { t } = useI18n();
  const { error, setError, clear } = useDialogError();

  const submit = async () => {
    try {
      clear();
      await onReject(member.nodeId);
      onClose();
    } catch (reason) {
      setError(reason);
    }
  };

  return (
    <Modal
      onClose={onClose}
      title={t("pending.rejectTitle")}
      description={t("pending.rejectBody")}
      footer={(
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button variant="danger" onClick={submit} disabled={busy} data-autofocus>
            {busy ? <Spinner /> : <Trash width={18} height={18} aria-hidden="true" />}
            {t("pending.reject")}
          </Button>
        </>
      )}
    >
      <ErrorBlock error={error} />
      <div className="member-identity">
        <div className="identifier">
          <p className="member-name">{member.name || (member.controller ? t("members.controller") : t("members.unnamed"))}</p>
          <p className="member-secondary mono">{member.nodeId}</p>
        </div>
      </div>
    </Modal>
  );
}

export function JoinDeviceSheet({ networkId, onClose }: { networkId: string; onClose: () => void }) {
  const { t } = useI18n();
  const command = t("join.command", { networkId });

  return (
    <Modal
      onClose={onClose}
      variant="sheet"
      title={t("join.title")}
      description={t("join.description")}
      footer={<Button variant="primary" onClick={onClose}>{t("join.close")}</Button>}
    >
      <ol className="join-steps">
        <li className="join-step">{t("join.stepInstall")}</li>
        <li className="join-step">
          {t("join.stepJoin")}
          <div className="command-box">
            <code>{command}</code>
            <CopyButton text={command} label={t("join.copy")} copiedLabel={t("join.copied")} />
          </div>
        </li>
        <li className="join-step">{t("join.stepApprove")}</li>
      </ol>
    </Modal>
  );
}
