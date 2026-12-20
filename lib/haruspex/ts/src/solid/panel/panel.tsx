import { createMemo, createSignal, For, Show } from "solid-js";
import {
  createPanelViewModel,
  isKnownInboxKind,
  type InboxPanelInput,
  type PanelTab,
} from "../../panel/view-model.js";

export interface InboxPanelProps {
  input: InboxPanelInput;
  initialTab?: PanelTab;
  onAction?(id: string, action: "accept" | "decline" | "dismiss" | "open", rev?: number): void;
}

export function InboxPanel(props: InboxPanelProps) {
  const [tab, setTab] = createSignal<PanelTab>(props.initialTab ?? "friends");
  const view = createMemo(() => createPanelViewModel(tab(), props.input));
  const tabs: PanelTab[] = ["friends", "requests", "knocks", "shares", "profile"];
  return (
    <section aria-label="inbox panel">
      <nav aria-label="inbox tabs">
        <For each={tabs}>
          {value => (
            <button
              type="button"
              aria-current={tab() === value ? "page" : undefined}
              onClick={() => setTab(value)}
            >
              {value}
            </button>
          )}
        </For>
      </nav>
      <Show
        when={view().cards.length > 0}
        fallback={<p>{view().emptyText}</p>}
      >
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
                    {card.action}
                  </button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
