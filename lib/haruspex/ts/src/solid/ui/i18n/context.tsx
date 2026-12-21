import { createContext, useContext, type ParentProps } from "solid-js";
import { defaultUiTranslator, type UiTranslator } from "../../../i18n/index.js";

const UiI18n = createContext<UiTranslator>(defaultUiTranslator);

export function UiI18nProvider(props: ParentProps<{ translate: UiTranslator }>) {
  const translate: UiTranslator = (key, ...args) => props.translate(key, ...args);
  return <UiI18n.Provider value={translate}>{props.children}</UiI18n.Provider>;
}

export function useT(): UiTranslator {
  return useContext(UiI18n);
}
