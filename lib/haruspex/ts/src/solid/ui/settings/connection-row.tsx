import { Match, Show, Switch } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type ConnectionStatus = "online" | "offline" | "starting" | "stopping";

export type ConnectionRowTranslate = (key:
  | "endpoint" | "online" | "offline" | "starting" | "stopping" | "start" | "stop",
) => string;

export interface ConnectionRowClasses {
  root?: string;
  copy?: string;
  label?: string;
  status?: string;
  address?: string;
  action?: string;
}

export interface ConnectionRowProps {
  status: ConnectionStatus;
  address?: string;
  translate: ConnectionRowTranslate;
  onStart: () => void;
  onStop: () => void;
  class?: string;
  classes?: ConnectionRowClasses;
}

export function ConnectionRow(props: ConnectionRowProps) {
  const actionClass = (variant: string) => joinClasses("hx-button", variant, props.classes?.action);
  return (
    <div class={joinClasses("hx-connection-row", props.classes?.root, props.class)} data-status={props.status}>
      <div class={joinClasses("hx-connection-row__copy", props.classes?.copy)}>
        <span class={joinClasses("hx-connection-row__label", props.classes?.label)}>{props.translate("endpoint")}</span>
        <span class={joinClasses("hx-connection-row__status", props.classes?.status)}>
          <span class="hx-connection-row__dot" aria-hidden="true" />
          {props.translate(props.status)}
        </span>
        <Show when={props.address}>
          <code class={joinClasses("hx-connection-row__address", props.classes?.address)}>{props.address}</code>
        </Show>
      </div>
      <Switch>
        <Match when={props.status === "online"}>
          <button type="button" class={actionClass("hx-button--danger")} onClick={() => props.onStop()}>{props.translate("stop")}</button>
        </Match>
        <Match when={props.status === "offline"}>
          <button type="button" class={actionClass("hx-button--primary")} onClick={() => props.onStart()}>{props.translate("start")}</button>
        </Match>
        <Match when={props.status === "starting" || props.status === "stopping"}>
          <button type="button" class={actionClass("hx-button--secondary")} disabled>
            {props.translate(props.status === "starting" ? "starting" : "stopping")}
          </button>
        </Match>
      </Switch>
    </div>
  );
}
