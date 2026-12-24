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
  return <UiI18n.Provider value={props.translate}><UiDates.Provider value={{
    locale: props.locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    timeZone: props.timeZone,
    now: props.now,
  }}>{props.children}</UiDates.Provider></UiI18n.Provider>;
}

export function useT(): UiTranslator {
  return useContext(UiI18n);
}

export function useDateFormatter() {
  const options = useContext(UiDates);
  const translate = useT();
  return (value: string | number | null, style: "relative" | "day" = "relative") =>
    formatDate(value, { ...options, now: options.now?.() ?? Date.now(), translate }, style);
}
