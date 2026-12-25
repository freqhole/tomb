import { splitProps } from "solid-js";
import { Button, type ButtonProps } from "../button/index.jsx";
import { Icon, type IconName } from "../icon/index.jsx";

export interface IconButtonProps extends Omit<ButtonProps, "aria-label" | "children"> {
  icon: IconName;
  label: string;
}

export function IconButton(props: IconButtonProps) {
  const [local, rest] = splitProps(props, ["icon", "label"]);
  return <Button variant="ghost" {...rest} data-icon-only aria-label={local.label}>
    <Icon name={local.icon} />
  </Button>;
}
