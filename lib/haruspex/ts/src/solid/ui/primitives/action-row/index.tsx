import { Show, type JSX } from "solid-js";

export interface ActionRowProps {
  label: JSX.Element;
  detail?: JSX.Element;
  leading?: JSX.Element;
  actions: JSX.Element;
}

export function ActionRow(props: ActionRowProps) {
  return <div data-hxp="action-row">
    {props.leading}
    <div data-row-copy>
      <div>{props.label}</div>
      <Show when={props.detail}><div data-row-detail>{props.detail}</div></Show>
    </div>
    <div data-row-actions>{props.actions}</div>
  </div>;
}
