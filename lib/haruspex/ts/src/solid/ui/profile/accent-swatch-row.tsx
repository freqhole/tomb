import { For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type AccentSwatchTone = "pink" | "violet" | "blue" | "green" | "orange" | "yellow" | "teal" | "rose";

export interface AccentSwatchOption {
  value: string;
  label: string;
  tone: AccentSwatchTone;
}

export interface AccentSwatchRowClasses {
  root?: string;
  swatch?: string;
  none?: string;
}

export interface AccentSwatchRowProps {
  label?: string;
  options: readonly AccentSwatchOption[];
  selected?: string;
  onSelect: (value: string) => void;
  allowNone?: boolean;
  class?: string;
  classes?: AccentSwatchRowClasses;
}

export function AccentSwatchRow(props: AccentSwatchRowProps) {
  const t = useT();
  const swatchClass = (...extra: Array<string | undefined>) => joinClasses("hx-accent-swatch", props.classes?.swatch, ...extra);
  const checked = (value: string) => ((props.selected ?? "") === value ? "true" : "false");

  return (
    <div role="radiogroup" aria-label={props.label ?? t("profile-accent")} class={joinClasses("hx-accent-swatch-row", props.classes?.root, props.class)}>
      <Show when={props.allowNone}>
        <button
          type="button"
          role="radio"
          aria-checked={checked("")}
          aria-label={t("profile-no-accent")}
          title={t("profile-no-accent")}
          class={swatchClass("hx-accent-swatch--none", props.classes?.none)}
          onClick={() => props.onSelect("")}
        />
      </Show>
      <For each={props.options}>{option => (
        <button
          type="button"
          role="radio"
          aria-checked={checked(option.value)}
          aria-label={option.label}
          title={option.label}
          class={swatchClass(`hx-accent-swatch--${option.tone}`)}
          onClick={() => props.onSelect(option.value)}
        />
      )}</For>
    </div>
  );
}
