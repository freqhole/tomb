import { splitProps, type JSX } from "solid-js";
import { Loading } from "../loading/index.jsx";

export interface ButtonProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "type"> {
  type?: "button" | "submit" | "reset";
  variant?: "primary" | "secondary" | "danger" | "ghost";
  loading?: boolean;
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
}

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ["variant", "loading", "onClick", "children"]);
  return <button type="button" {...rest} data-hxp="button" data-variant={local.variant ?? "secondary"}
    aria-busy={local.loading || undefined} aria-disabled={local.loading || rest["aria-disabled"]}
    onClick={event => {
      if (local.loading || rest["aria-disabled"] === true || rest["aria-disabled"] === "true") {
        event.preventDefault();
        event.stopPropagation();
      } else local.onClick?.(event);
    }}>{local.children}{local.loading ? <Loading /> : null}</button>;
}
