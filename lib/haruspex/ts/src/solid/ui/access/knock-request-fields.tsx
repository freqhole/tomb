import { KnockRequestFields, type KnockRequestFieldsProps } from "../../knock/knock-request-fields.jsx";
import { joinClasses } from "../join-classes.js";

export type HxKnockRequestFieldsProps = KnockRequestFieldsProps;

export function HxKnockRequestFields(props: HxKnockRequestFieldsProps) {
  return (
    <KnockRequestFields
      idPrefix={props.idPrefix}
      initialUsername={props.initialUsername}
      scope={props.scope}
      resource={props.resource}
      message={props.message}
      onMessageChange={props.onMessageChange}
      maxMessageLength={props.maxMessageLength}
      classes={{
        container: joinClasses("hx-knock-fields", props.classes?.container),
        description: joinClasses("hx-knock-fields__description", props.classes?.description),
        label: joinClasses("hx-knock-fields__label", props.classes?.label),
        input: joinClasses("hx-knock-fields__input", props.classes?.input),
        message: joinClasses("hx-knock-fields__message", props.classes?.message),
      }}
    />
  );
}
