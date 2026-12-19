import { FluentBundle, FluentResource } from "@fluent/bundle";
import { parseCatalog } from "./catalog.js";
import {
  DEFAULT_LOCALE,
  ENGLISH_CATALOG,
  type MessageKey,
  type MessageParameters,
} from "./generated.js";
import type { UiLocalization, UiTranslator } from "./types.js";

export function createUiTranslator(config: UiLocalization): UiTranslator {
  const locales = [...new Set([config.locale, config.fallbackLocale ?? DEFAULT_LOCALE])];
  const bundles = locales.map((locale) => {
    Intl.getCanonicalLocales(locale);
    const catalogs = config.catalogs[locale];
    if (!catalogs) throw new Error(`no translation catalogs configured for ${locale}`);
    const bundle = new FluentBundle(locale);
    catalogs.forEach((source, index) => {
      parseCatalog(source);
      const errors = bundle.addResource(new FluentResource(source), { allowOverrides: index > 0 });
      if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
    });
    return bundle;
  });
  function translate<Key extends MessageKey>(
    key: Key,
    ...args: keyof MessageParameters[Key] extends never
      ? [parameters?: never]
      : [parameters: MessageParameters[Key]]
  ): string {
    const [id, attribute] = key.split(".");
    for (const bundle of bundles) {
      const message = bundle.getMessage(id);
      const pattern = attribute ? message?.attributes[attribute] : message?.value;
      if (pattern == null) continue;
      return bundle.formatPattern(pattern, args[0]);
    }
    throw new Error(`missing translation: ${key}`);
  }
  return translate;
}

export const defaultUiTranslator = createUiTranslator({
  locale: DEFAULT_LOCALE,
  catalogs: { [DEFAULT_LOCALE]: [ENGLISH_CATALOG] },
});
