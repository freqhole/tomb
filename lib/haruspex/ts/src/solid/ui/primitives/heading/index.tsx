import { splitProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";

export interface HeadingProps extends JSX.HTMLAttributes<HTMLHeadingElement> {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  size?: "title" | "heading" | "display";
}

export function Heading(props: HeadingProps) {
  const [local, rest] = splitProps(props, ["level", "size"]);
  return <Dynamic component={`h${local.level}` as const} {...rest} data-hxp="heading" data-size={local.size ?? "heading"} />;
}
