import { splitProps } from "solid-js";
import { SocialPanel, type SocialPanelProps } from "./social-panel.jsx";
import { WorkspaceFrame } from "./workspace-layout.jsx";

export interface WorkspaceProps extends Omit<SocialPanelProps, "Flyout" | "dismissOnClickOutside" | "expandable" | "open" | "onOpenChange"> {
  class?: string;
}

/** fills its host; give the host a block size when embedding it in a page. */
export function Workspace(props: WorkspaceProps) {
  const [local, panel] = splitProps(props, ["class"]);
  return <WorkspaceFrame class={local.class}>
    {(open, setOpen) => <SocialPanel {...panel} open={open()} onOpenChange={setOpen} dismissOnClickOutside={false} />}
  </WorkspaceFrame>;
}
