import { createUniqueId, For, Show } from "solid-js";
import { EmptyState } from "../shared/empty-state.jsx";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { OutboxGroup } from "./outbox-group.jsx";
import { RequestBoxHeader, type RequestBoxName } from "./request-box-header.jsx";
import { RequestItem, type RequestItemAction, type RequestItemView } from "./request-item.jsx";

export interface RequestBoxOutboxGroupView {
  id: string;
  label: string;
  items: readonly RequestItemView[];
}

export interface RequestBoxClasses {
  root?: string;
  panel?: string;
  list?: string;
  item?: string;
}

export interface RequestBoxProps {
  selected: RequestBoxName;
  /** items to show in the inbox; the host has already applied the resolved filter. */
  inbox: readonly RequestItemView[];
  /** groups to show in the outbox; the host has already applied the resolved filter. */
  outboxGroups: readonly RequestBoxOutboxGroupView[];
  inboxCount: number;
  showResolved: boolean;
  clearDisabled?: boolean;
  onSelect: (box: RequestBoxName) => void;
  onToggleResolved: (showResolved: boolean) => void;
  onClearAll: () => void;
  onAction: (action: RequestItemAction, id: string) => void;
  class?: string;
  classes?: RequestBoxClasses;
}

export function RequestBox(props: RequestBoxProps) {
  const t = useT();
  const id = createUniqueId();
  const item = (view: RequestItemView) => (
    <RequestItem item={view} onAction={props.onAction} />
  );

  return (
    <section class={joinClasses("hx-request-box", props.classes?.root, props.class)}>
      <RequestBoxHeader
        selected={props.selected}
        inboxCount={props.inboxCount}
        showResolved={props.showResolved}
        clearDisabled={props.clearDisabled}
        idPrefix={id}
        panelId={`${id}-panel`}
        onSelect={props.onSelect}
        onToggleResolved={props.onToggleResolved}
        onClearAll={props.onClearAll}
      />
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${props.selected}`}
        class={joinClasses("hx-request-box__panel", props.classes?.panel)}
      >
        <Show
          when={props.selected === "inbox"}
          fallback={
            <Show when={props.outboxGroups.length > 0} fallback={<EmptyState title={t("requests-box-empty-outbox")} />}>
              <For each={props.outboxGroups}>
                {group => (
                  <OutboxGroup label={group.label} count={group.items.length}>
                    <For each={group.items}>{item}</For>
                  </OutboxGroup>
                )}
              </For>
            </Show>
          }
        >
          <Show when={props.inbox.length > 0} fallback={<EmptyState title={t("requests-box-empty-inbox")} />}>
            <ul class={joinClasses("hx-request-box__list", props.classes?.list)}>
              <For each={props.inbox}>{view => <li class={props.classes?.item}>{item(view)}</li>}</For>
            </ul>
          </Show>
        </Show>
      </div>
    </section>
  );
}
