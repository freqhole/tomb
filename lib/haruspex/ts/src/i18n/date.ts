import { defaultUiTranslator } from "./fluent.js";
import type { UiTranslator } from "./types.js";

export interface DateFormatOptions {
  locale: string;
  timeZone?: string;
  now: number;
  translate?: UiTranslator;
}

export function formatDate(
  value: string | number | null,
  options: DateFormatOptions,
  style: "relative" | "day" = "relative",
): string {
  const t = options.translate ?? defaultUiTranslator;
  if (value === null) return t("date-never");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(options.now)) return "";
  const { locale, timeZone, now } = options;
  const dateOnly = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (dateOnly && date.toISOString().slice(0, 10) !== value) return "";
  const dateOptions = { timeZone };
  const dayNumber = (input: Date) => {
    const parts = new Intl.DateTimeFormat("en-US", { ...dateOptions, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(input);
    const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(item => item.type === type)?.value);
    return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
  };
  const today = new Date(now);
  const day = dateOnly ? date.getTime() / 86_400_000 : dayNumber(date);
  const days = day - dayNumber(today);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const lower = (text: string) => text.toLocaleLowerCase(locale);
  if (style === "day") {
    if (days === 0 || days === -1) return lower(relative.format(days, "day"));
    return lower(new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", timeZone: dateOnly ? "UTC" : timeZone }).format(date));
  }
  if (dateOnly && days >= -1) return lower(relative.format(days, "day"));
  const difference = date.getTime() - now;
  const magnitude = Math.abs(difference);
  if (magnitude < 60_000) return t("date-just-now");
  if (magnitude < 3_600_000) return lower(relative.format(Math.trunc(difference / 60_000), "minute"));
  if (days === -1) return lower(relative.format(-1, "day"));
  if (magnitude < 6 * 3_600_000) return lower(relative.format(Math.trunc(difference / 3_600_000), "hour"));
  if (days === 0) {
    const time = lower(new Intl.DateTimeFormat(locale, { ...dateOptions, hour: "numeric", minute: "2-digit" }).format(date));
    return t("date-today-at", { time });
  }
  if (days > 0) return lower(relative.format(days, "day"));
  if (Math.abs(days) < 7) return lower(relative.format(days, "day"));
  const year = (input: Date, zone = timeZone) => new Intl.DateTimeFormat(locale, { timeZone: zone, year: "numeric" }).format(input);
  return lower(new Intl.DateTimeFormat(locale, {
    timeZone: dateOnly ? "UTC" : timeZone, month: "short", day: "numeric",
    ...(year(date, dateOnly ? "UTC" : timeZone) !== year(today) ? { year: "numeric" } : {}),
  }).format(date));
}
