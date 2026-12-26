import { AuthFormView, type AuthButtonProps, type AuthFormViewProps } from "../../auth/auth-form-view.jsx";
import { joinClasses } from "../join-classes.js";

export type HxAuthFormProps = AuthFormViewProps;

/** default button slot; the headless button drops its variant, so this one turns it into a class. */
export function HxAuthButton(props: AuthButtonProps) {
  return (
    <button
      type={props.type}
      disabled={props.disabled}
      class={joinClasses("hx-button", `hx-button--${props.variant}`, props.class)}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export function HxAuthForm(props: HxAuthFormProps) {
  return (
    <AuthFormView
      {...props}
      class={joinClasses("hx-auth-form", props.class)}
      components={{ Button: HxAuthButton, ...props.components }}
    />
  );
}
