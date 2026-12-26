import { Show, type JSX } from "solid-js";
import { Heading, type HeadingProps } from "../heading/index.jsx";
import { Text } from "../text/index.jsx";

export interface EmptyStateProps {
  heading: string;
  level: HeadingProps["level"];
  detail?: string;
  illustration?: JSX.Element;
  action?: JSX.Element;
}

export function EmptyState(props: EmptyStateProps) {
  return <div data-hxp="empty-state">
    {props.illustration}
    <Heading level={props.level} size="title">{props.heading}</Heading>
    <Show when={props.detail}><Text as="p" tone="muted">{props.detail}</Text></Show>
    {props.action}
  </div>;
}
