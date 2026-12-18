"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Xmark } from "iconoir-react";
import { useI18n } from "@/i18n/provider";
import { Button } from "./ui";

const focusableSelector = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

const closeDurationMs = 150;

type ModalProps = {
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  variant?: "dialog" | "sheet";
  closeLabel?: string;
};

export function Modal({
  onClose,
  title,
  description,
  children,
  footer,
  variant = "dialog",
  closeLabel,
}: ModalProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descriptionId = useId();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [closing, setClosing] = useState(false);

  const requestClose = useCallback(() => {
    if (closing) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(onClose, closeDurationMs);
  }, [closing, onClose]);
  const requestCloseRef = useRef(requestClose);
  useEffect(() => {
    requestCloseRef.current = requestClose;
  }, [requestClose]);

  // When the focused control turns disabled (a submit button while saving), browsers move focus
  // to <body>, outside the dialog's own key handler. Catch keys there so Escape still closes and
  // Tab lands back inside. Keys from inside any element are left alone, and only the topmost
  // dialog answers.
  useEffect(() => {
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      const surface = surfaceRef.current;
      if (!surface || event.defaultPrevented) return;
      if (event.target !== document.body && event.target !== document.documentElement) return;
      const open = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (open[open.length - 1] !== surface) return;
      if (event.key === "Escape") {
        event.preventDefault();
        requestCloseRef.current();
      } else if (event.key === "Tab") {
        event.preventDefault();
        surface.focus();
      }
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const frame = window.requestAnimationFrame(() => {
      const first = surfaceRef.current?.querySelector<HTMLElement>("[data-autofocus], " + focusableSelector);
      first?.focus();
    });

    return () => {
      window.cancelAnimationFrame(frame);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      document.body.style.overflow = previousOverflow;
      previousFocusRef.current?.focus();
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      requestClose();
      return;
    }
    if (event.key !== "Tab" || !surfaceRef.current) return;

    const focusable = Array.from(surfaceRef.current.querySelectorAll<HTMLElement>(focusableSelector)).filter(
      (element) => !element.hasAttribute("disabled") && element.getAttribute("aria-hidden") !== "true",
    );
    if (focusable.length === 0) {
      event.preventDefault();
      surfaceRef.current.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className={`modal-backdrop ${variant === "sheet" ? "sheet-backdrop" : ""}`}
      data-closing={closing || undefined}
      onMouseDown={(event) => event.target === event.currentTarget && requestClose()}
    >
      <div
        ref={surfaceRef}
        className={`modal-surface ${variant === "sheet" ? "sheet-surface" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="modal-header">
          <div>
            <h2 className="modal-title" id={titleId}>{title}</h2>
            {description ? <p className="modal-description" id={descriptionId}>{description}</p> : null}
          </div>
          <Button iconOnly variant="quiet" onClick={requestClose} aria-label={closeLabel ?? t("common.close")}>
            <Xmark width={20} height={20} aria-hidden="true" />
          </Button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
