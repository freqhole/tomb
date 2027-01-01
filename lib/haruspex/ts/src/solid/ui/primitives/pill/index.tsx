import type { JSX } from "solid-js";

export interface PillProps {
  children: JSX.Element;
}

export function Pill(props: PillProps) {
  return <span data-hxp="pill">{props.children}</span>;
}
