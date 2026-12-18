"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { NavArrowDown, Plus, WarningTriangle } from "iconoir-react";
import {
  channelDraft,
  channelType,
  isApiError,
  readChannelDraft,
  type ChannelDraft,
  type ChannelFieldErrors,
  type ChannelRequest,
  type ChannelTarget,
  type FrontendApi,
  type NotificationChannel,
  type NotificationLocale,
} from "@/domain";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { Button, FieldError, Skeleton, Spinner, StatusBadge } from "./ui";
import { useResource } from "./use-resource";

type Translate = (key: MessageKey, variables?: Record<string, string | number>) => string;

const REASON_KEYS: Partial<Record<string, MessageKey>> = {
  redirect_rejected: "notifications.reasonRedirect",
  timeout: "notifications.reasonTimeout",
  tls_failed: "notifications.reasonTls",
  connection_failed: "notifications.reasonConnection",
  dns_failed: "notifications.reasonDns",
  target_not_allowed: "notifications.reasonTarget",
  telegram_invalid_token: "notifications.reasonTelegramToken",
  telegram_chat_not_found: "notifications.reasonTelegramChat",
  telegram_forbidden: "notifications.reasonTelegramForbidden",
  telegram_rate_limited: "notifications.reasonTelegramRateLimited",
  telegram_bad_request: "notifications.reasonTelegramRejected",
};

/** A delivery failure reason from the backend, in words. */
export function notificationReasonText(t: Translate, reason: string | null): string {
  const status = reason?.match(/^http_status_(\d{3})$/)?.[1];
  if (status) return t("notifications.reasonStatus", { status });
  const key = reason ? REASON_KEYS[reason] : undefined;
  return key ? t(key) : t("notifications.reasonOther", { code: reason ?? "—" });
}

type Notice = { ok: boolean; text: string } | null;

function saveErrorKey(error: unknown): MessageKey {
  if (!isApiError(error)) return "notifications.saveFailed";
  if (error.code === "target_not_allowed") return "notifications.errorTarget";
  if (error.code === "invalid_webhook_url") return "notifications.errorUrl";
  if (error.code === "invalid_telegram_bot_token") return "notifications.errorBotTokenRejected";
  if (error.code === "invalid_telegram_chat_id") return "notifications.errorChatIdRejected";
  if (error.code === "channel_limit_reached") return "notifications.errorLimit";
  return "notifications.saveFailed";
}

const FIELD_ERROR_COPY = {
  name: { required: "notifications.nameRequired" },
  url: { required: "notifications.urlRequired" },
  key: { invalid: "notifications.errorKey" },
  botToken: { required: "notifications.botTokenRequired", invalid: "notifications.errorBotToken" },
  chatId: { required: "notifications.chatIdRequired", invalid: "notifications.errorChatId" },
} as const satisfies { [Field in keyof ChannelFieldErrors]-?: Record<NonNullable<ChannelFieldErrors[Field]>, MessageKey> };

function fieldErrorCopy(errors: ChannelFieldErrors): Partial<Record<keyof ChannelFieldErrors, MessageKey>> {
  return {
    name: errors.name && FIELD_ERROR_COPY.name[errors.name],
    url: errors.url && FIELD_ERROR_COPY.url[errors.url],
    key: errors.key && FIELD_ERROR_COPY.key[errors.key],
    botToken: errors.botToken && FIELD_ERROR_COPY.botToken[errors.botToken],
    chatId: errors.chatId && FIELD_ERROR_COPY.chatId[errors.chatId],
  };
}

function ChannelForm({
  editing,
  busy,
  onCancel,
  onSubmit,
  onDirtyChange,
}: {
  editing: ChannelTarget;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (request: ChannelRequest) => Promise<MessageKey | null>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { locale: uiLocale, t } = useI18n();
  const id = useId();
  const channel = editing.mode === "edit" ? editing.channel : null;
  const type = channelType(editing);
  const [initialDraft] = useState<ChannelDraft>(() => channelDraft(editing, uiLocale === "en" ? "en" : "zh"));
  const [draft, setDraft] = useState<ChannelDraft>(initialDraft);
  const field = <K extends keyof ChannelDraft>(key: K) => (value: ChannelDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const { name, url, hmacKey, removeKey, botToken, chatId, locale, enabled } = draft;
  const [setName, setUrl, setHmacKey, setRemoveKey] = [field("name"), field("url"), field("hmacKey"), field("removeKey")];
  const [setBotToken, setChatId, setLocale, setEnabled] = [field("botToken"), field("chatId"), field("locale"), field("enabled")];
  const [errors, setErrors] = useState<Partial<Record<keyof ChannelFieldErrors, MessageKey>>>({});
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const dirty = name !== initialDraft.name
    || url !== initialDraft.url
    || hmacKey !== initialDraft.hmacKey
    || removeKey !== initialDraft.removeKey
    || botToken !== initialDraft.botToken
    || chatId !== initialDraft.chatId
    || locale !== initialDraft.locale
    || enabled !== initialDraft.enabled;
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const reading = readChannelDraft(editing, draft);
    setErrors(reading.ok ? {} : fieldErrorCopy(reading.errors));
    setFailure(null);
    if (!reading.ok) return;
    setFailure(await onSubmit(reading.request));
  };

  const webhook = channel?.type === "webhook" ? channel.webhook : null;
  const title = channel
    ? t("notifications.formEdit", { name: channel.name })
    : t(type === "telegram" ? "notifications.formAddTelegram" : "notifications.formAdd");
  return (
    <form className="channel-form" aria-label={title} onSubmit={(event) => void submit(event)} noValidate>
      <h2 className="config-group-title">{title}</h2>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-name`}>{t("notifications.name")}</label>
        <input
          id={`${id}-name`}
          className="input"
          value={name}
          maxLength={64}
          autoComplete="off"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? `${id}-name-error` : undefined}
          onChange={(event) => setName(event.target.value)}
        />
        {errors.name ? <FieldError id={`${id}-name-error`}>{t(errors.name)}</FieldError> : null}
      </div>
      {type === "webhook" ? (
        <>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-url`}>{t("notifications.url")}</label>
            <input
              id={`${id}-url`}
              className="input mono"
              type="url"
              inputMode="url"
              value={url}
              maxLength={2048}
              autoComplete="off"
              spellCheck={false}
              placeholder={channel ? t("notifications.urlKeep") : "https://"}
              aria-invalid={errors.url ? true : undefined}
              aria-describedby={`${id}-url-hint${errors.url ? ` ${id}-url-error` : ""}`}
              onChange={(event) => setUrl(event.target.value)}
            />
            <p className="field-hint" id={`${id}-url-hint`}>
              {webhook ? `${webhook.urlSummary} · ${t("notifications.urlHint")}` : t("notifications.urlHint")}
            </p>
            {errors.url ? <FieldError id={`${id}-url-error`}>{t(errors.url)}</FieldError> : null}
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-key`}>{t("notifications.hmacKey")}</label>
            <input
              id={`${id}-key`}
              className="input mono"
              type="password"
              value={hmacKey}
              maxLength={256}
              autoComplete="new-password"
              spellCheck={false}
              disabled={removeKey}
              placeholder={webhook?.hmacKeySet ? t("notifications.hmacKeep") : undefined}
              aria-invalid={errors.key ? true : undefined}
              aria-describedby={`${id}-key-hint ${id}-key-verify${errors.key ? ` ${id}-key-error` : ""}`}
              onChange={(event) => setHmacKey(event.target.value)}
            />
            <p className="field-hint" id={`${id}-key-hint`}>{t("notifications.hmacHint")}</p>
            <p className="field-hint" id={`${id}-key-verify`}>{t("notifications.hmacVerifyHint")}</p>
            {errors.key ? <FieldError id={`${id}-key-error`}>{t(errors.key)}</FieldError> : null}
            {webhook?.hmacKeySet ? (
              <label className="channel-check">
                <input
                  type="checkbox"
                  checked={removeKey}
                  onChange={(event) => {
                    setRemoveKey(event.target.checked);
                    if (event.target.checked) setHmacKey("");
                  }}
                />
                <span>{t("notifications.hmacRemove")}</span>
              </label>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-token`}>{t("notifications.botToken")}</label>
            <input
              id={`${id}-token`}
              className="input mono"
              type="password"
              value={botToken}
              maxLength={128}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={channel ? t("notifications.botTokenKeep") : undefined}
              aria-invalid={errors.botToken ? true : undefined}
              aria-describedby={`${id}-token-hint${errors.botToken ? ` ${id}-token-error` : ""}`}
              onChange={(event) => setBotToken(event.target.value)}
            />
            <p className="field-hint" id={`${id}-token-hint`}>{t("notifications.botTokenHint")}</p>
            {errors.botToken ? <FieldError id={`${id}-token-error`}>{t(errors.botToken)}</FieldError> : null}
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-chat`}>{t("notifications.chatId")}</label>
            <input
              id={`${id}-chat`}
              className="input mono"
              value={chatId}
              maxLength={40}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={errors.chatId ? true : undefined}
              aria-describedby={`${id}-chat-hint${errors.chatId ? ` ${id}-chat-error` : ""}`}
              onChange={(event) => setChatId(event.target.value)}
            />
            <p className="field-hint" id={`${id}-chat-hint`}>{t("notifications.chatIdHint")}</p>
            {errors.chatId ? <FieldError id={`${id}-chat-error`}>{t(errors.chatId)}</FieldError> : null}
          </div>
        </>
      )}
      <div className="channel-form-row">
        <div className="field">
          <label className="field-label" htmlFor={`${id}-locale`}>{t("notifications.locale")}</label>
          <div className="select-wrap">
            <select
              id={`${id}-locale`}
              className="select"
              value={locale}
              onChange={(event) => setLocale(event.target.value as NotificationLocale)}
            >
              <option value="zh">{t("notifications.localeZh")}</option>
              <option value="en">{t("notifications.localeEn")}</option>
            </select>
            <NavArrowDown className="select-chevron" width={16} height={16} aria-hidden="true" />
          </div>
        </div>
        <label className="channel-switch">
          <input type="checkbox" role="switch" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{t("notifications.enabled")}</span>
        </label>
      </div>
      {failure ? <p className="field-error" role="alert">{t(failure)}</p> : null}
      <div className="inline-actions channel-form-actions">
        <Button variant="quiet" onClick={onCancel} disabled={busy}>{t("notifications.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? <Spinner /> : null}<span>{t("notifications.save")}</span>
        </Button>
      </div>
    </form>
  );
}

function ChannelRow({
  channel,
  busy,
  onTest,
  onEdit,
  onDelete,
}: {
  channel: NotificationChannel;
  busy: boolean;
  onTest: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { locale, t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const time = (ms: number) => new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
  const last = channel.lastResult;
  const confirmLabel = t("notifications.confirmDelete", { name: channel.name });
  return (
    <li className="channel-row">
      <div className="identifier">
        <p className="member-name" title={channel.name}>{channel.name}</p>
        <p className="member-secondary mono channel-url">
          {channel.type === "webhook"
            ? channel.webhook.urlSummary
            : t("notifications.telegramChat", { chatId: channel.telegram.chatId })}
        </p>
      </div>
      <div className="channel-state">
        <div className="channel-badges">
          <StatusBadge tone={channel.enabled ? "online" : "unknown"}>
            {t(channel.enabled ? "notifications.stateEnabled" : "notifications.stateDisabled")}
          </StatusBadge>
          <span>
            {channel.type === "webhook"
              ? t(channel.webhook.hmacKeySet ? "notifications.signed" : "notifications.unsigned")
              : t("notifications.typeTelegram")}
          </span>
          <span>{t(channel.locale === "en" ? "notifications.localeEn" : "notifications.localeZh")}</span>
        </div>
        <p className={last && !last.ok ? "channel-last channel-last-failed" : "channel-last"}>
          {last === null
            ? t("notifications.never")
            : last.ok
              ? t("notifications.lastOk", { time: time(last.atMs) })
              : t("notifications.lastFailed", { time: time(last.atMs), reason: notificationReasonText(t, last.reason) })}
        </p>
      </div>
      {confirming ? (
        <div className="inline-actions channel-actions" role="group" aria-label={confirmLabel}>
          <span className="channel-confirm">{confirmLabel}</span>
          <Button variant="quiet" onClick={() => setConfirming(false)} disabled={busy}>{t("notifications.cancel")}</Button>
          <Button variant="danger" onClick={onDelete} disabled={busy}>{t("notifications.delete")}</Button>
        </div>
      ) : (
        <div className="inline-actions channel-actions">
          <Button onClick={onTest} disabled={busy}>{t("notifications.test")}</Button>
          <Button variant="quiet" onClick={onEdit} disabled={busy}>{t("notifications.edit")}</Button>
          <Button variant="quiet" onClick={() => setConfirming(true)} disabled={busy}>{t("notifications.delete")}</Button>
        </div>
      )}
    </li>
  );
}

/** The Network's Notification channels: webhooks and Telegram chats told about new Pending members. */
export function NotificationsPanel({
  api,
  onDirtyChange,
}: {
  api: FrontendApi;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const { data: channels, failed, loading, settled, retry, update: replace } = useResource(() => api.notificationChannels(), [api]);
  const [editing, setEditing] = useState<ChannelTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);
  useEffect(() => {
    if (!editing) onDirtyChangeRef.current?.(false);
  }, [editing]);
  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);
  const save = async (request: ChannelRequest): Promise<MessageKey | null> => {
    setBusy(true);
    setNotice(null);
    try {
      if (request.kind === "update") {
        const updated = await api.updateNotificationChannel(request.id, request.patch);
        replace((channels) => channels.map((item) => item.id === updated.id ? updated : item));
      } else {
        const created = await api.createNotificationChannel(request.input);
        replace((channels) => [...channels, created]);
      }
      setEditing(null);
      return null;
    } catch (error) {
      return saveErrorKey(error);
    } finally {
      setBusy(false);
    }
  };

  const test = async (channel: NotificationChannel) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await api.testNotificationChannel(channel.id);
      setNotice(result.ok
        ? { ok: true, text: t("notifications.testOk", { name: channel.name }) }
        : { ok: false, text: t("notifications.testFailed", { name: channel.name, reason: notificationReasonText(t, result.reason) }) });
      const latest = await api.notificationChannels().catch(() => null);
      if (latest) replace(() => latest);
    } catch {
      setNotice({ ok: false, text: t("notifications.testFailed", { name: channel.name, reason: notificationReasonText(t, null) }) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (channel: NotificationChannel) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteNotificationChannel(channel.id);
      replace((channels) => channels.filter((item) => item.id !== channel.id));
      if (editing?.mode === "edit" && editing.channel.id === channel.id) setEditing(null);
    } catch {
      setNotice({ ok: false, text: t("notifications.saveFailed") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface surface-section" aria-labelledby="notifications-heading" aria-busy={loading}>
      <div className="section-heading">
        <div>
          <h1 className="page-title" id="notifications-heading">{t("notifications.title")}</h1>
          <p className="section-count">{t("notifications.description")}</p>
        </div>
        {loading && settled ? <Spinner /> : null}
        {channels && channels.length > 0 && !editing ? (
          <div className="inline-actions">
            <Button variant="primary" onClick={() => { setNotice(null); setEditing({ mode: "add", type: "webhook" }); }} disabled={busy}>
              <Plus width={18} height={18} aria-hidden="true" /><span>{t("notifications.add")}</span>
            </Button>
            <Button variant="secondary" onClick={() => { setNotice(null); setEditing({ mode: "add", type: "telegram" }); }} disabled={busy}>
              <Plus width={18} height={18} aria-hidden="true" /><span>{t("notifications.addTelegram")}</span>
            </Button>
          </div>
        ) : null}
      </div>

      <p className={notice && !notice.ok ? "channel-notice channel-notice-failed" : "channel-notice"} role="status">
        {notice?.text ?? ""}
      </p>

      {editing ? (
        <ChannelForm
          key={editing.mode === "edit" ? editing.channel.id : `add-${editing.type}`}
          editing={editing}
          busy={busy}
          onCancel={() => setEditing(null)}
          onSubmit={save}
          onDirtyChange={onDirtyChange}
        />
      ) : null}

      {!settled ? (
        <div aria-hidden="true"><Skeleton height={44} /><div style={{ height: 10 }} /><Skeleton height={44} /></div>
      ) : failed || !channels ? (
        <div className="health-banner health-banner-danger" role="alert">
          <WarningTriangle width={21} height={21} aria-hidden="true" />
          <div className="health-copy"><p className="health-body">{t("notifications.error")}</p></div>
          <Button variant="secondary" onClick={retry} disabled={loading}>{t("notifications.retry")}</Button>
        </div>
      ) : channels.length === 0 ? (
        editing ? null : (
          <div className="channel-empty">
            <p className="quiet-empty">{t("notifications.empty")}</p>
            <div className="inline-actions">
              <Button variant="primary" onClick={() => { setNotice(null); setEditing({ mode: "add", type: "webhook" }); }} disabled={busy}>
                <Plus width={18} height={18} aria-hidden="true" /><span>{t("notifications.add")}</span>
              </Button>
              <Button variant="secondary" onClick={() => { setNotice(null); setEditing({ mode: "add", type: "telegram" }); }} disabled={busy}>
                <Plus width={18} height={18} aria-hidden="true" /><span>{t("notifications.addTelegram")}</span>
              </Button>
            </div>
          </div>
        )
      ) : (
        <ul className="channel-list" aria-label={t("notifications.list")}>
          {channels.map((channel) => (
            <ChannelRow
              key={channel.id}
              channel={channel}
              busy={busy}
              onTest={() => void test(channel)}
              onEdit={() => { setNotice(null); setEditing({ mode: "edit", channel }); }}
              onDelete={() => void remove(channel)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
