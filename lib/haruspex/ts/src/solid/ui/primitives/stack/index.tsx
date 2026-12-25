import { splitProps, type JSX } from "solid-js";

export type PrimitiveGap = "none" | "xs" | "sm" | "md" | "lg";

export interface StackProps extends JSX.HTMLAttributes<HTMLDivElement> {
  gap?: PrimitiveGap;
}

export function Stack(props: StackProps) {
  const [local, rest] = splitProps(props, ["gap"]);
  return <div {...rest} data-hxp="stack" data-gap={local.gap ?? "md"} />;
}
