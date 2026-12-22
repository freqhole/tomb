import type { Component } from "solid-js";
import {
  createHttpLychgateClient,
  createIdbLychgateDirectoryStore,
  type LychgateAdapters,
  type LychgateDirectoryStore,
} from "../src/lychgate/index.js";
import {
  LychgateAccountPanel,
  LychgateSelector,
  type LychgateAccountPanelProps,
  type LychgateSelectorProps,
} from "../src/solid/views.js";
import {
  createUiTranslator,
  DEFAULT_LOCALE,
  ENGLISH_CATALOG,
  type UiLocalization,
  type UiTranslator,
} from "../src/i18n/index.js";

export interface SiteConfig {
  localization: UiLocalization;
  translate: UiTranslator;
  initialLychgate?: string;
  directory: LychgateDirectoryStore;
  adapters: LychgateAdapters;
  account: Omit<LychgateAccountPanelProps, "client" | "onError">;
  theme?: Record<`--${string}`, string>;
  components: {
    Accounts: Component<LychgateAccountPanelProps>;
    Selector: Component<LychgateSelectorProps>;
  };
  onError(error: unknown): void;
}

// select catalogs here; append FTL fragments for site-specific copy overrides.
const localization: UiLocalization = {
  locale: DEFAULT_LOCALE,
  catalogs: { [DEFAULT_LOCALE]: [ENGLISH_CATALOG] },
};

export const siteConfig: SiteConfig = {
  localization,
  translate: createUiTranslator(localization),
  initialLychgate: import.meta.env.VITE_HARUSPEX_HUB,
  directory: createIdbLychgateDirectoryStore(),
  adapters: { http: (target) => createHttpLychgateClient(target.url) },
  account: { requireInvite: false },
  components: { Accounts: LychgateAccountPanel, Selector: LychgateSelector },
  onError: (error) => console.error("haruspex request failed:", error),
};
