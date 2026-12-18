"use client";

import { HalfMoon, Language, NavArrowDown, SunLight } from "iconoir-react";
import { useI18n } from "@/i18n/provider";
import { useTheme, type ThemePreference } from "./providers";
import { Button } from "./ui";

export function HeaderControls() {
  const { locale, t, toggleLocale } = useI18n();
  const { preference, resolvedTheme, setPreference } = useTheme();

  return (
    <div className="header-actions">
      <Button variant="quiet" onClick={toggleLocale} aria-label={t("app.language")}>
        <Language width={18} height={18} aria-hidden="true" />
        <span className="button-label">{locale === "zh-CN" ? "EN" : "简中"}</span>
      </Button>
      <label className="header-select-wrap">
        {resolvedTheme === "dark" ? <HalfMoon width={18} height={18} aria-hidden="true" /> : <SunLight width={18} height={18} aria-hidden="true" />}
        <span className="sr-only">{t("app.theme")}</span>
        <select
          value={preference}
          onChange={(event) => setPreference(event.target.value as ThemePreference)}
          aria-label={t("app.theme")}
        >
          <option value="system">{locale === "zh-CN" ? "跟随系统" : "System"}</option>
          <option value="light">{locale === "zh-CN" ? "浅色" : "Light"}</option>
          <option value="dark">{locale === "zh-CN" ? "深色" : "Dark"}</option>
        </select>
        <NavArrowDown className="header-select-chevron" width={16} height={16} aria-hidden="true" />
      </label>
    </div>
  );
}
