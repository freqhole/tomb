import type { JSX } from "solid-js";

export interface BadgeProps {
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  children: JSX.Element;
}

export function Badge(props: BadgeProps) {
  return <span data-hxp="badge" data-tone={props.tone ?? "neutral"}>{props.children}</span>;
}
