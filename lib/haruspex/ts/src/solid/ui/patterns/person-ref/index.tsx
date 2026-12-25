import { For, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { Button, Inline, Pill, Stack, Text } from "../../primitives/index.js";
import { HoverCard } from "../hover-card/index.jsx";

export interface PersonRefProps {
  name: string;
  avatar: JSX.Element;
  avatarOnly?: boolean;
  label?: JSX.Element;
  onOpenPerson: () => void;
  card: (openPerson: () => void) => JSX.Element;
}

export interface PersonRefCardProps {
  name: string;
  avatar: JSX.Element;
  summary?: JSX.Element;
  apps?: readonly string[];
  groups?: readonly string[];
  actions?: readonly string[];
  onOpenPerson?: () => void;
}

export function PersonRef(props: PersonRefProps) {
  return <HoverCard label={props.name} triggerHasLabel={!props.avatarOnly} trigger={<span data-person-trigger>
    <span aria-hidden="true">{props.avatar}</span>
    <Show when={!props.avatarOnly}><span>{props.label ?? props.name}</span></Show>
  </span>}>{props.card(() => props.onOpenPerson())}</HoverCard>;
}

export function PersonRefCard(props: PersonRefCardProps) {
  return <Stack gap="sm" data-hx-pattern="person-card">
    <Dynamic component={props.onOpenPerson ? Button : "span"} variant={props.onOpenPerson ? "ghost" : undefined}
      data-person-summary onClick={props.onOpenPerson}>
      {props.avatar}
      <span>
        <Text as="strong">{props.name}</Text>
        <Show when={props.summary}><Text tone="muted" size="label">{props.summary}</Text></Show>
        <Show when={props.apps?.length || props.groups?.length}>
          <span data-person-chips>
            <For each={props.apps?.slice(0, 3)}>{app => <Pill>{app}</Pill>}</For>
            <For each={props.groups}>{group => <Pill>{group}</Pill>}</For>
          </span>
        </Show>
      </span>
    </Dynamic>
    <Show when={props.onOpenPerson && props.actions?.length}>
      <Inline gap="xs" wrap>
        <For each={props.actions?.slice(0, 2)}>{action => <Button onClick={props.onOpenPerson}>{action}</Button>}</For>
      </Inline>
    </Show>
  </Stack>;
}
