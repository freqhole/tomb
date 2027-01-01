import { children, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { TabBar, type TabBarOption } from "../patterns/tab-bar/index.jsx";

export type PanelTab = "friends" | "requests" | "profile" | "settings";

export type PanelPopoverTabOption<Tab extends string = PanelTab> = TabBarOption<Tab>;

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
  const body = children(() => props.children);
  return (
    <section class={joinClasses("hx-panel-popover", props.classes?.root, props.class)} aria-label={props.ariaLabel}>
      <TabBar label={props.ariaLabel} tabs={props.tabs} selected={props.selected} onSelect={props.onSelect}
        activationMode="manual"
        classes={{ list: props.classes?.tabs, tab: props.classes?.tab, count: props.classes?.count }}>{tab =>
        <Show when={tab === props.selected}>
          <div class={joinClasses("hx-panel-popover__body", props.classes?.body)}
            style={{ "max-block-size": props.bodyMaxHeight ?? "28rem" }}>{body()}</div>
        </Show>
      }</TabBar>
      <Show when={props.primaryAction}>
        <div class={joinClasses("hx-panel-popover__action", props.classes?.action)}>{props.primaryAction}</div>
      </Show>
    </section>
  );
}
