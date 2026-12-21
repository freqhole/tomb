import { HubAccountPanel, type HubAccountPanelProps } from "../../hub/hub-account-view.jsx";
import { joinClasses } from "../join-classes.js";
import { HxAuthButton } from "./auth-form.jsx";

export type HxHubAccountPanelProps = HubAccountPanelProps;

export function HxHubAccountPanel(props: HxHubAccountPanelProps) {
  return (
    <HubAccountPanel
      {...props}
      class={joinClasses("hx-hub-account", props.class)}
      authComponents={{ Button: HxAuthButton, ...props.authComponents }}
    />
  );
}
