import { Match, Show, Switch } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type ConnectionStatus = "online" | "offline" | "starting" | "stopping";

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
  onStart?: () => void;
  onStop?: () => void;
  class?: string;
  classes?: ConnectionRowClasses;
}

export function ConnectionRow(props: ConnectionRowProps) {
  const t = useT();
  const actionClass = (variant: string) => joinClasses("hx-button", variant, props.classes?.action);
  return (
    <div class={joinClasses("hx-connection-row", props.classes?.root, props.class)} data-status={props.status}>
      <div class={joinClasses("hx-connection-row__copy", props.classes?.copy)}>
        <span class={joinClasses("hx-connection-row__label", props.classes?.label)}>{t("settings-connection-endpoint")}</span>
        <span class={joinClasses("hx-connection-row__status", props.classes?.status)}>
          <span class="hx-connection-row__dot" aria-hidden="true" />
          {t(`settings-connection-${props.status}`)}
        </span>
        <Show when={props.address}>
          <code class={joinClasses("hx-connection-row__address", props.classes?.address)}>{props.address}</code>
        </Show>
      </div>
      <Show when={props.onStart || props.onStop}>
        <Switch>
          <Match when={props.status === "online" && props.onStop}>
            <button type="button" class={actionClass("hx-button--danger")} onClick={() => props.onStop?.()}>{t("settings-connection-stop")}</button>
          </Match>
          <Match when={props.status === "offline" && props.onStart}>
            <button type="button" class={actionClass("hx-button--primary")} onClick={() => props.onStart?.()}>{t("settings-connection-start")}</button>
          </Match>
          <Match when={props.status === "starting" || props.status === "stopping"}>
            <button type="button" class={actionClass("hx-button--secondary")} disabled>
              {t(props.status === "starting" ? "settings-connection-starting" : "settings-connection-stopping")}
            </button>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}
