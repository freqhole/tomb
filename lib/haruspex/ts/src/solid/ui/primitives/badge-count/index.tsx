import { Show, type JSX } from "solid-js";
import { useT } from "../../i18n/context.jsx";

export interface BadgeCountProps {
  count: number;
  max?: number;
  offset?: "none" | "slight" | "inset";
  label?: string;
  countClass?: string;
  children: JSX.Element;
}

export function BadgeCount(props: BadgeCountProps) {
  const t = useT();
  const max = () => Math.max(0, Math.trunc(props.max ?? 99));
  const count = () => Math.trunc(props.count);
  return <span data-hxp="badge-count" data-offset={props.offset ?? "slight"}>
    {props.children}
    <Show when={count() > 0}>
      <span data-count class={props.countClass}>
        <span aria-hidden="true">{count() > max() ? t("primitives-count-capped", { max: max() }) : count()}</span>
        <span data-visually-hidden>{props.label ?? t("primitives-count-exact", { count: count() })}</span>
      </span>
    </Show>
  </span>;
}
