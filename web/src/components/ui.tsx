"use client";

import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { CheckCircle, Copy, Eye, EyeClosed } from "iconoir-react";
import { useI18n } from "@/i18n/provider";

type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  iconOnly?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className = "", variant = "secondary", iconOnly = false, type = "button", ...props },
  ref,
) {
  const classes = ["button", `button-${variant}`, iconOnly ? "button-icon" : "", className].filter(Boolean).join(" ");
  return <button ref={ref} type={type} className={classes} {...props} />;
});

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Plain-HTTP or restricted contexts fall through to the textarea execCommand fallback.
  }

  if (typeof document === "undefined" || !document.body) return false;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  try {
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.inset = "0";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus();
  }
}

type CopyButtonProps = {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
};

export function CopyButton({ text, label, copiedLabel, className = "" }: CopyButtonProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copyLabel = label ?? t("common.copy");
  const visibleCopied = t("common.copied");
  const announcedCopied = copiedLabel ?? visibleCopied;
  const isCopied = status === "copied";

  const onCopy = async () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const ok = await writeClipboardText(text);
    if (ok) {
      setStatus("copied");
      timerRef.current = window.setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 2000);
    } else {
      setStatus("failed");
    }
  };

  return (
    <span className="copy-action">
      <Button
        iconOnly={!isCopied}
        variant="quiet"
        className={[isCopied ? "copy-button-copied" : "", className].filter(Boolean).join(" ")}
        onClick={() => void onCopy()}
        aria-label={isCopied ? announcedCopied : copyLabel}
        title={isCopied ? announcedCopied : copyLabel}
      >
        {isCopied ? (
          <>
            <CheckCircle width={18} height={18} aria-hidden="true" />
            <span>{visibleCopied}</span>
          </>
        ) : (
          <Copy width={18} height={18} aria-hidden="true" />
        )}
      </Button>
      <span className="sr-only" aria-live="polite">{isCopied ? announcedCopied : ""}</span>
      {status === "failed" ? (
        <span className="copy-error" role="alert">{t("common.copyFailed")}</span>
      ) : null}
    </span>
  );
}

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  toggleDisabled?: boolean;
};

export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(function PasswordInput(
  { className = "input", disabled, toggleDisabled, ...props },
  ref,
) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);

  return (
    <div className="password-wrap">
      <input
        ref={ref}
        className={className}
        type={visible ? "text" : "password"}
        disabled={disabled}
        {...props}
      />
      <Button
        className="password-toggle"
        iconOnly
        variant="quiet"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? t("login.hidePassword") : t("login.showPassword")}
        aria-pressed={visible}
        disabled={toggleDisabled ?? disabled}
      >
        {visible
          ? <EyeClosed width={18} height={18} aria-hidden="true" />
          : <Eye width={18} height={18} aria-hidden="true" />}
      </Button>
    </div>
  );
});

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner" role={label ? "status" : undefined} aria-label={label}>
      <span className="spinner-ring" aria-hidden="true" />
    </span>
  );
}

export type StatusTone = "online" | "offline" | "unknown" | "pending" | "protected" | "stale";

export function StatusBadge({ tone, children, dot = false }: { tone: StatusTone; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`status-badge status-${tone}`}>
      {dot ? <span className="status-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p className="field-error" id={id} role="alert">
      {children}
    </p>
  );
}

export function Skeleton({ width = "100%", height = 16 }: { width?: string | number; height?: number }) {
  return <div className="skeleton" aria-hidden="true" style={{ width, height }} />;
}
