import type { Component } from "solid-js";
import {
  createHttpHubClient,
  createIdbHubDirectoryStore,
  type HubAdapters,
  type HubDirectoryStore,
} from "../src/hub/index.js";
import {
  HubAccountPanel,
  HubSelector,
  type HubAccountPanelProps,
  type HubSelectorProps,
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
  initialHub?: string;
  directory: HubDirectoryStore;
  adapters: HubAdapters;
  account: Omit<HubAccountPanelProps, "client" | "onError">;
  theme?: Record<`--${string}`, string>;
  components: {
    Accounts: Component<HubAccountPanelProps>;
    Selector: Component<HubSelectorProps>;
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
  initialHub: import.meta.env.VITE_HARUSPEX_HUB,
  directory: createIdbHubDirectoryStore(),
  adapters: { http: (target) => createHttpHubClient(target.url) },
  account: { requireInvite: false },
  components: { Accounts: HubAccountPanel, Selector: HubSelector },
  onError: (error) => console.error("haruspex request failed:", error),
};
