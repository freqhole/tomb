import { splitProps } from "solid-js";
import { HubSelector, type HubSelectorProps } from "../../hub/hub-selector.jsx";
import { joinClasses } from "../join-classes.js";

export interface HxHubSelectorProps extends HubSelectorProps {
  class?: string;
}

export function HxHubSelector(props: HxHubSelectorProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <div class={joinClasses("hx-hub-selector", local.class)}>
      <HubSelector {...rest} />
    </div>
  );
}
