import { For, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { Button, Pill, Stack, Text } from "../../primitives/index.js";
import { HoverCard } from "../hover-card/index.jsx";

export interface PersonRefProps {
  name: string;
  /** left out for a name-only trigger, such as a chat sender. */
  avatar?: JSX.Element;
  avatarOnly?: boolean;
  label?: JSX.Element;
  /** a second line under the label (a status or bio); the trigger's accessible name stays the name. */
  detail?: JSX.Element;
  onOpenPerson: () => void;
  card: (openPerson: () => void) => JSX.Element;
}

export interface PersonRefCardProps {
  name: string;
  avatar: JSX.Element;
  summary?: JSX.Element;
  apps?: readonly string[];
  groups?: readonly string[];
  onOpenPerson?: () => void;
  /** shown under the summary, outside the open-person button. */
  footer?: JSX.Element;
}

export function PersonRef(props: PersonRefProps) {
  return <HoverCard label={props.name} triggerHasLabel={!props.avatarOnly} trigger={<span class="hx-person" data-person-trigger>
    <Show when={props.avatar}><span aria-hidden="true">{props.avatar}</span></Show>
    <Show when={!props.avatarOnly}><span class="hx-person__copy" data-person-label>
      <span>{props.label ?? props.name}</span>
      {/* the hover card repeats the detail, so the trigger is named by the person alone. */}
      <Show when={props.detail}><span data-person-detail aria-hidden="true">{props.detail}</span></Show>
    </span></Show>
  </span>}>{props.card(() => props.onOpenPerson())}</HoverCard>;
}

export function PersonRefCard(props: PersonRefCardProps) {
  return <Stack gap="sm" data-hx-pattern="person-card">
    <Dynamic component={props.onOpenPerson ? Button : "span"} variant={props.onOpenPerson ? "ghost" : undefined}
      data-person-summary onClick={props.onOpenPerson}>
      <span class="hx-person">
      {props.avatar}
      <span class="hx-person__copy">
        <Text as="strong">{props.name}</Text>
        <Show when={props.summary}><span data-person-card-about>{props.summary}</span></Show>
        <Show when={props.apps?.length || props.groups?.length}>
          <span data-person-chips>
            <For each={props.apps?.slice(0, 3)}>{app => <Pill>{app}</Pill>}</For>
            <For each={props.groups}>{group => <Pill>{group}</Pill>}</For>
          </span>
        </Show>
      </span>
      </span>
    </Dynamic>
    {props.footer}
  </Stack>;
}
