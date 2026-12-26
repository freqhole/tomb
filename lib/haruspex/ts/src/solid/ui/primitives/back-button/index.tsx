import { splitProps } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { IconButton, type IconButtonProps } from "../icon-button/index.jsx";

export interface BackButtonProps extends Omit<IconButtonProps, "icon" | "label"> {
  label?: string;
}

export function BackButton(props: BackButtonProps) {
  const t = useT();
  const [local, rest] = splitProps(props, ["label"]);
  return <IconButton {...rest} icon="chevron-left" label={local.label ?? t("primitives-back")} data-back />;
}
