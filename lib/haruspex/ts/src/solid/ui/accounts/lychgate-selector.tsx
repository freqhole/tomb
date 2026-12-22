import { splitProps } from "solid-js";
import { LychgateSelector, type LychgateSelectorProps } from "../../lychgate/lychgate-selector.jsx";
import { joinClasses } from "../join-classes.js";

export interface HxLychgateSelectorProps extends LychgateSelectorProps {
  class?: string;
}

export function HxLychgateSelector(props: HxLychgateSelectorProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <div class={joinClasses("hx-lychgate-selector", local.class)}>
      <LychgateSelector {...rest} />
    </div>
  );
}
