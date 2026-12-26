import { Show, type JSX } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { IconButton } from "../icon-button/index.jsx";

export interface ToastProps {
  message?: string;
  tone?: "neutral" | "success" | "danger";
  action?: JSX.Element;
  onDismiss?: () => void;
}

export function Toast(props: ToastProps) {
  const t = useT();
  return <div data-hxp="toast" data-tone={props.tone ?? "neutral"} data-visible={props.message ? "" : undefined}>
    <div role={props.tone === "danger" ? "alert" : "status"} aria-atomic="true">{props.message}</div>
    <Show when={props.message}>
      {props.action}
      <Show when={props.onDismiss}>
        <IconButton icon="close" label={t("primitives-toast-dismiss")} onClick={() => props.onDismiss?.()} />
      </Show>
    </Show>
  </div>;
}
