import { LychgateAccountPanel, type LychgateAccountPanelProps } from "../../lychgate/lychgate-account-view.jsx";
import { joinClasses } from "../join-classes.js";
import { HxAuthButton } from "./auth-form.jsx";

export type HxLychgateAccountPanelProps = LychgateAccountPanelProps;

export function HxLychgateAccountPanel(props: HxLychgateAccountPanelProps) {
  return (
    <LychgateAccountPanel
      {...props}
      class={joinClasses("hx-lychgate-account", props.class)}
      authComponents={{ Button: HxAuthButton, ...props.authComponents }}
    />
  );
}
