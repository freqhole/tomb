import { splitProps } from "solid-js";
import type { StackProps } from "../stack/index.jsx";

export interface InlineProps extends StackProps {
  wrap?: boolean;
  align?: "start" | "center" | "end" | "baseline";
}

export function Inline(props: InlineProps) {
  const [local, rest] = splitProps(props, ["gap", "wrap", "align"]);
  return <div {...rest} data-hxp="inline" data-gap={local.gap ?? "sm"}
    data-wrap={local.wrap === false ? undefined : ""} data-align={local.align ?? "center"} />;
}
