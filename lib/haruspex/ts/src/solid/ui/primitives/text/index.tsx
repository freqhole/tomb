import { splitProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";

export interface TextProps extends JSX.HTMLAttributes<HTMLElement> {
  as?: "span" | "p" | "div" | "strong" | "small";
  size?: "caption" | "label" | "body" | "title";
  tone?: "default" | "muted" | "danger";
}

export function Text(props: TextProps) {
  const [local, rest] = splitProps(props, ["as", "size", "tone"]);
  return <Dynamic component={local.as ?? "span"} {...rest} data-hxp="text" data-size={local.size ?? "body"} data-tone={local.tone} />;
}
