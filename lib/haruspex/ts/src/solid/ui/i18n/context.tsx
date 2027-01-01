import { createContext, useContext, type ParentProps } from "solid-js";
import { defaultUiTranslator, type UiTranslator } from "../../../i18n/index.js";
import { formatDate, type DateFormatOptions } from "../../../i18n/date.js";

const UiI18n = createContext<UiTranslator>(defaultUiTranslator);
const UiDates = createContext<Omit<DateFormatOptions, "now" | "translate"> & { now?: () => number }>({
  locale: Intl.DateTimeFormat().resolvedOptions().locale,
});

export function UiI18nProvider(props: ParentProps<{
  translate: UiTranslator;
  locale?: string;
  timeZone?: string;
  now?: () => number;
}>) {
  // the context values stay the same objects and read the props on each use, so a new translator, locale or
  // time zone updates every text that was rendered with them.
  const translate = ((key, ...args) => props.translate(key, ...args)) as UiTranslator;
  const dates = {
    get locale() { return props.locale ?? Intl.DateTimeFormat().resolvedOptions().locale; },
    get timeZone() { return props.timeZone; },
    get now() { return props.now; },
  };
  return <UiI18n.Provider value={translate}><UiDates.Provider value={dates}>{props.children}</UiDates.Provider></UiI18n.Provider>;
}

export function useT(): UiTranslator {
  return useContext(UiI18n);
}

/** the current time the dates are read against; a sample world can run on its own clock. */
export function useNow(): () => number {
  const options = useContext(UiDates);
  return () => options.now?.() ?? Date.now();
}

export function useDateFormatter() {
  const options = useContext(UiDates);
  const translate = useT();
  return (value: string | number | null, style: "relative" | "day" = "relative") =>
    formatDate(value, { ...options, now: options.now?.() ?? Date.now(), translate }, style);
}
