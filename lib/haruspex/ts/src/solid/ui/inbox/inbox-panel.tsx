import { splitProps } from "solid-js";
import { InboxPanel, type InboxPanelProps } from "../../panel/panel.jsx";
import { joinClasses } from "../join-classes.js";

export interface HxInboxPanelProps extends InboxPanelProps {
  class?: string;
}

export function HxInboxPanel(props: HxInboxPanelProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <div class={joinClasses("hx-inbox-panel", local.class)}>
      <InboxPanel {...rest} />
    </div>
  );
}
