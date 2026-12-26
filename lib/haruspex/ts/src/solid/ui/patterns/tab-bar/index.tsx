import { Tabs } from "@kobalte/core/tabs";
import { For, Show, type JSX } from "solid-js";
import { BadgeCount, Button, Icon, type IconName } from "../../primitives/index.js";
import { OverflowBar } from "../overflow-bar.jsx";

export interface TabBarOption<T extends string = string> {
  id: T;
  label: string;
  count?: number;
  countLabel?: string;
  disabled?: boolean;
  // shown instead of the label when the host marks the bar compact (`data-compact` on an ancestor).
  icon?: IconName;
}

export interface TabBarProps<T extends string = string> {
  label: string;
  tabs: readonly TabBarOption<T>[];
  badgeMax?: number;
  selected: T;
  onSelect: (tab: T) => void;
  activationMode?: "automatic" | "manual";
  children: (tab: T) => JSX.Element;
  class?: string;
  classes?: { list?: string; tab?: string; count?: string };
  /** a grouped workspace can expose the same tab bodies as sections instead of tabs. */
  grouped?: boolean;
  showSection?: (tab: T) => boolean;
}

export function TabBar<T extends string>(props: TabBarProps<T>) {
  return <Tabs data-hx-pattern="tab-bar" class={props.class} value={props.selected}
    onChange={value => {
      const tab = props.tabs.find(tab => tab.id === value);
      if (tab) props.onSelect(tab.id);
    }} activationMode={props.activationMode ?? "automatic"}>
    <OverflowBar hidden={props.grouped}>
      <Tabs.List aria-label={props.label} class={props.classes?.list}>
        <For each={props.tabs}>{(tab, index) => <Tabs.Trigger as={Button} variant="ghost" value={tab.id} disabled={tab.disabled}
          class={props.classes?.tab} data-tour={`tab-${tab.id}`} title={tab.icon ? tab.label : undefined}
          data-tab-end={tab.icon && index() > 0 && !props.tabs[index() - 1]?.icon ? "" : undefined}>
          <BadgeCount count={tab.count ?? 0} max={props.badgeMax} label={tab.countLabel} offset="none" countClass={props.classes?.count}>
            <Show when={tab.icon} fallback={tab.label}>{icon => <>
              <span data-tab-icon><Icon name={icon()} /></span>
              <span data-tab-label>{tab.label}</span>
            </>}</Show>
          </BadgeCount>
        </Tabs.Trigger>}</For>
      </Tabs.List>
    </OverflowBar>
    <For each={props.tabs}>{tab => <Tabs.Content value={tab.id} forceMount={props.grouped}
      hidden={props.grouped ? !props.showSection?.(tab.id) : undefined}
      role={props.grouped ? "group" : "tabpanel"}
      aria-label={props.grouped ? tab.label : undefined}
      data-workspace-section={props.grouped ? tab.id : undefined}>{props.children(tab.id)}</Tabs.Content>}</For>
  </Tabs>;
}
