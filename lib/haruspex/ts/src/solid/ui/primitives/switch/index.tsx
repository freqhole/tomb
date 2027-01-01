import { Checkbox, type CheckboxProps } from "../checkbox/index.jsx";

export type SwitchProps = Omit<CheckboxProps, "role" | "indeterminate">;

export function Switch(props: SwitchProps) {
  return <Checkbox {...props} role="switch" />;
}
