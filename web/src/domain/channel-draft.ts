import type {
  NotificationChannel,
  NotificationChannelInput,
  NotificationChannelPatch,
  NotificationChannelType,
  NotificationLocale,
} from "./types";

/** Adding a channel of one type, or editing an existing channel. */
export type ChannelTarget =
  | { mode: "add"; type: NotificationChannelType }
  | { mode: "edit"; channel: NotificationChannel };

/** The channel form as typed; secrets left empty mean "keep the stored one" when editing. */
export type ChannelDraft = {
  name: string;
  locale: NotificationLocale;
  enabled: boolean;
  url: string;
  hmacKey: string;
  removeKey: boolean;
  botToken: string;
  chatId: string;
};

export type ChannelFieldErrors = {
  name?: "required";
  url?: "required";
  key?: "invalid";
  botToken?: "required" | "invalid";
  chatId?: "required" | "invalid";
};

export type ChannelRequest =
  | { kind: "create"; input: NotificationChannelInput }
  | { kind: "update"; id: string; patch: NotificationChannelPatch };

export type ChannelDraftReading = { ok: true; request: ChannelRequest } | { ok: false; errors: ChannelFieldErrors };

const HMAC_KEY_PATTERN = /^[\x21-\x7e]{16,256}$/;
// The same shapes the backend accepts: a BotFather token, a numeric chat ID or @channelname.
const BOT_TOKEN_PATTERN = /^[0-9]{1,20}:[A-Za-z0-9_-]{20,100}$/;
const CHAT_ID_PATTERN = /^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

export function channelType(target: ChannelTarget): NotificationChannelType {
  return target.mode === "edit" ? target.channel.type : target.type;
}

export function channelDraft(target: ChannelTarget, defaultLocale: NotificationLocale): ChannelDraft {
  const channel = target.mode === "edit" ? target.channel : null;
  return {
    name: channel?.name ?? "",
    locale: channel?.locale ?? defaultLocale,
    enabled: channel?.enabled ?? true,
    url: "",
    hmacKey: "",
    removeKey: false,
    botToken: "",
    chatId: channel?.type === "telegram" ? channel.telegram.chatId : "",
  };
}

/** Checks the draft and, when it holds, says what to send: a new channel, or a patch that sends a secret only when one was typed. */
export function readChannelDraft(target: ChannelTarget, draft: ChannelDraft): ChannelDraftReading {
  const values = { ...draft, name: draft.name.trim(), url: draft.url.trim(), botToken: draft.botToken.trim(), chatId: draft.chatId.trim() };
  const type = channelType(target);
  const creating = target.mode === "add";
  const errors: ChannelFieldErrors = {};
  if (!values.name) errors.name = "required";
  if (type === "webhook") {
    if (creating && !values.url) errors.url = "required";
    if (values.hmacKey && !HMAC_KEY_PATTERN.test(values.hmacKey)) errors.key = "invalid";
  } else {
    if (creating && !values.botToken) errors.botToken = "required";
    else if (values.botToken && !BOT_TOKEN_PATTERN.test(values.botToken)) errors.botToken = "invalid";
    if (!values.chatId) errors.chatId = "required";
    else if (!CHAT_ID_PATTERN.test(values.chatId)) errors.chatId = "invalid";
  }
  if (Object.keys(errors).length) return { ok: false, errors };

  const common = { name: values.name, enabled: values.enabled, locale: values.locale };
  if (target.mode === "add") {
    const input: NotificationChannelInput = type === "telegram"
      ? { type, ...common, telegram: { botToken: values.botToken, chatId: values.chatId } }
      : { type, ...common, webhook: { url: values.url, ...(values.hmacKey ? { hmacKey: values.hmacKey } : {}) } };
    return { ok: true, request: { kind: "create", input } };
  }

  const channel = target.channel;
  const patch: NotificationChannelPatch = { ...common };
  if (channel.type === "webhook") {
    const webhook: NonNullable<NotificationChannelPatch["webhook"]> = {};
    if (values.url) webhook.url = values.url;
    if (values.removeKey) webhook.hmacKey = null;
    else if (values.hmacKey) webhook.hmacKey = values.hmacKey;
    if (Object.keys(webhook).length) patch.webhook = webhook;
  } else {
    const telegram: NonNullable<NotificationChannelPatch["telegram"]> = {};
    if (values.botToken) telegram.botToken = values.botToken;
    if (values.chatId !== channel.telegram.chatId) telegram.chatId = values.chatId;
    if (Object.keys(telegram).length) patch.telegram = telegram;
  }
  return { ok: true, request: { kind: "update", id: channel.id, patch } };
}
