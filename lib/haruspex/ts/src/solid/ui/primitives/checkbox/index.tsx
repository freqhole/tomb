import { splitProps, type JSX } from "solid-js";

export interface CheckboxProps extends Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "type" | "onChange"> {
  label: string;
  onChange?: (checked: boolean) => void;
}

export function Checkbox(props: CheckboxProps) {
  const [local, input] = splitProps(props, ["label", "onChange"]);
  return <label data-hxp="checkbox">
    <input {...input} type="checkbox" onChange={event => local.onChange?.(event.currentTarget.checked)} />
    <span>{local.label}</span>
  </label>;
}
