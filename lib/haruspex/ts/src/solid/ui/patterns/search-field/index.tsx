import { Show, splitProps, type JSX } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { Icon, IconButton, TextField, type TextFieldProps } from "../../primitives/index.js";

export interface SearchFieldProps extends Omit<TextFieldProps, "value" | "onInput" | "type" | "prefix" | "suffix" | "ref"> {
  value: string;
  onValueChange: (value: string) => void;
  clearLabel?: string;
  hideClearWhenEmpty?: boolean;
  // a primary action beside the field, e.g. the tab's accent `+` button.
  action?: JSX.Element;
}

export function SearchField(props: SearchFieldProps) {
  const t = useT();
  const [local, inputProps] = splitProps(props, ["onValueChange", "clearLabel", "hideClearWhenEmpty", "action"]);
  let input!: HTMLInputElement;
  return <div data-hx-pattern="search" data-with-action={local.action ? "" : undefined}>
    <TextField hideLabel placeholder={props.label} {...inputProps} ref={element => { input = element; }} type="search"
      onInput={event => local.onValueChange(event.currentTarget.value)} prefix={<Icon name="search" />}
      suffix={<Show when={props.value || local.hideClearWhenEmpty === false}><IconButton variant="ghost" icon="close" label={local.clearLabel ?? t("list-search-clear")}
        disabled={!props.value || props.disabled || props.readOnly} onClick={() => {
          local.onValueChange("");
          input.focus();
        }} /></Show>} />
    <Show when={local.action}><div data-search-action>{local.action}</div></Show>
  </div>;
}
