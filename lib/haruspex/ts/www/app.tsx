import { createMemo, onMount, Show } from "solid-js";
import { createHubSelection } from "../src/solid/index.js";
import { connectHub } from "../src/hub/index.js";
import { UiI18nProvider } from "../src/solid/ui/i18n/context.jsx";
import { siteConfig as config } from "./site.config.js";

export function App() {
  const Selector = config.components.Selector;
  const Accounts = config.components.Accounts;
  const t = config.translate;
  const selection = createHubSelection({
    initialHub: config.initialHub,
    store: config.directory,
    onError: config.onError,
  });
  const connection = createMemo(() => {
    const target = selection.selected();
    if (!target) return null;
    try {
      return { client: connectHub(target, config.adapters) };
    } catch (error) {
      config.onError(error);
      return { error: error instanceof Error ? error.message : t("hub-connection-failed") };
    }
  });
  onMount(() => {
    void selection.load();
  });
  return (
    <UiI18nProvider translate={t}>
      <main>
        <h1>{t("site-title")}</h1>
        <p>{t("site-description")}</p>
        <Selector selection={selection} />
        <Show when={connection()} keyed>
          {(connection) =>
            "client" in connection && connection.client ? (
              <Accounts {...config.account} client={connection.client} onError={config.onError} />
            ) : (
              <p role="alert">{connection.error}</p>
            )
          }
        </Show>
      </main>
    </UiI18nProvider>
  );
}
