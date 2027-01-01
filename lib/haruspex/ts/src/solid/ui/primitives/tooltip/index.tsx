// Kobalte uses the same 0.13 line as spume; keep its overlay behavior behind this port.
import { Tooltip as KobalteTooltip } from "@kobalte/core/tooltip";
import { splitProps } from "solid-js";
import { Button, type ButtonProps } from "../button/index.jsx";

export interface TooltipProps extends ButtonProps {
  description: string;
  placement?: "top" | "bottom" | "left" | "right";
}

export function Tooltip(props: TooltipProps) {
  const [local, trigger] = splitProps(props, ["description", "placement"]);
  return <KobalteTooltip placement={local.placement ?? "top"} gutter={8} openDelay={250}>
    <KobalteTooltip.Trigger as={Button} {...trigger} />
    <KobalteTooltip.Content data-hxp="tooltip">{local.description}</KobalteTooltip.Content>
  </KobalteTooltip>;
}
