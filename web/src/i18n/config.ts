export const supportedLocales = ["zh-CN", "en"] as const;

export type Locale = (typeof supportedLocales)[number];

export const defaultLocale: Locale = "zh-CN";
export const localeStorageKey = "zt.quiet-mesh.locale.v1";

export function normalizeLocale(value: string | null | undefined): Locale {
  if (value?.toLowerCase().startsWith("en")) return "en";
  return "zh-CN";
}

export function getInitialLocale(): Locale {
  if (typeof window === "undefined") return defaultLocale;
  try {
    const stored = window.localStorage.getItem(localeStorageKey);
    return stored ? normalizeLocale(stored) : defaultLocale;
  } catch {
    return defaultLocale;
  }
}
