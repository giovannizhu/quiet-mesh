export function formatRelativeTime(timestampMs: number | null, nowMs = Date.now(), locale = "zh-CN"): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return null;
  const seconds = Math.round((timestampMs - nowMs) / 1000);
  const absolute = Math.abs(seconds);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (absolute < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}
