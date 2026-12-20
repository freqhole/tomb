import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { defaultUiTranslator, type UiTranslator } from "../../i18n/index.js";
import {
  createPanelViewModel,
  isKnownInboxKind,
  type InboxPanelInput,
  type PanelTab,
} from "../../panel/view-model.js";

export interface InboxPanelProps {
  input: InboxPanelInput;
  initialTab?: PanelTab;
  translate?: UiTranslator;
  /** show loading instead of cards or an error until the current load settles. */
  loading?: boolean;
  /** display-ready error text supplied by the host. */
  error?: string;
  onAction?(id: string, action: "accept" | "decline" | "dismiss" | "open", rev?: number): void;
}

export function InboxPanel(props: InboxPanelProps) {
  const [tab, setTab] = createSignal<PanelTab>(props.initialTab ?? "friends");
  const view = createMemo(() => createPanelViewModel(tab(), props.input));
  const tabs: PanelTab[] = ["friends", "requests", "knocks", "shares", "profile"];
  const t = () => props.translate ?? defaultUiTranslator;
  return (
    <section aria-label={t()("inbox-panel")}>
      <nav aria-label={t()("inbox-tabs")}>
        <For each={tabs}>
          {value => (
            <button
              type="button"
              aria-current={tab() === value ? "page" : undefined}
              onClick={() => setTab(value)}
            >
              {t()(`inbox-tab-${value}`)}
            </button>
          )}
        </For>
      </nav>
      <Switch fallback={<p>{t()(`inbox-empty-${tab()}`)}</p>}>
        <Match when={props.loading}>
          <p role="status">{t()("inbox-loading")}</p>
        </Match>
        <Match when={props.error}>
          <p role="alert">{props.error}</p>
        </Match>
        <Match when={view().cards.length > 0}>
          <ul>
            <For each={view().cards}>
              {card => (
                <li>
                  <strong>{card.title}</strong>
                  <Show when={card.subtitle}><span>{card.subtitle}</span></Show>
                  <Show when={card.safe && isKnownInboxKind(card.kind) && card.action === "open" && props.onAction}>
                    <button
                      type="button"
                      onClick={() => card.rev === undefined
                        ? props.onAction?.(card.id, card.action!)
                        : props.onAction?.(card.id, card.action!, card.rev)}
                    >
                      {t()("inbox-open")}
                    </button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Match>
      </Switch>
    </section>
  );
}
