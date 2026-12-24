import { createUniqueId, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type PanelTab = "friends" | "requests" | "profile" | "settings";

export interface PanelPopoverTabOption<Tab extends string = PanelTab> {
  id: Tab;
  label: string;
  count?: number;
}

export interface PanelPopoverClasses {
  root?: string;
  tabs?: string;
  tab?: string;
  count?: string;
  body?: string;
  action?: string;
}

export interface PanelPopoverProps<Tab extends string = PanelTab> {
  tabs: readonly PanelPopoverTabOption<Tab>[];
  selected: Tab;
  onSelect: (tab: Tab) => void;
  children?: JSX.Element;
  bodyMaxHeight?: string;
  primaryAction?: JSX.Element;
  ariaLabel: string;
  class?: string;
  classes?: PanelPopoverClasses;
}

export function PanelPopover<Tab extends string = PanelTab>(props: PanelPopoverProps<Tab>) {
  const id = createUniqueId();

  return (
    <section class={joinClasses("hx-panel-popover", props.classes?.root, props.class)} aria-label={props.ariaLabel}>
      <div role="tablist" class={joinClasses("hx-panel-popover__tabs", props.classes?.tabs)}>
        <For each={props.tabs}>{tab => (
          <button
            type="button"
            role="tab"
            data-tour={`tab-${tab.id}`}
            id={`${id}-tab-${tab.id}`}
            class={joinClasses("hx-panel-popover__tab", props.classes?.tab)}
            aria-selected={props.selected === tab.id ? "true" : "false"}
            aria-controls={`${id}-body`}
            onClick={() => props.onSelect(tab.id)}
          >
            {tab.label}
            <Show when={tab.count !== undefined}>
              <span class={joinClasses("hx-panel-popover__count", props.classes?.count)}>{tab.count}</span>
            </Show>
          </button>
        )}</For>
      </div>
      <div
        role="tabpanel"
        id={`${id}-body`}
        aria-labelledby={`${id}-tab-${props.selected}`}
        class={joinClasses("hx-panel-popover__body", props.classes?.body)}
        style={{ "max-block-size": props.bodyMaxHeight ?? "28rem" }}
        tabIndex={0}
      >
        {props.children}
      </div>
      <Show when={props.primaryAction}>
        <div class={joinClasses("hx-panel-popover__action", props.classes?.action)}>{props.primaryAction}</div>
      </Show>
    </section>
  );
}
