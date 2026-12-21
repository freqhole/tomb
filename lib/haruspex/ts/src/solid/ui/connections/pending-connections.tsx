import { PendingConnections, type PendingConnectionsProps } from "../../peers/pending-connections.jsx";
import { joinClasses } from "../join-classes.js";

export type HxPendingConnectionsProps = PendingConnectionsProps;

export function HxPendingConnections(props: HxPendingConnectionsProps) {
  return (
    <PendingConnections
      pending={props.pending}
      emptyText={props.emptyText}
      onSelect={(pending) => props.onSelect(pending)}
      onRetry={(pending) => props.onRetry(pending)}
      onRemove={(pending) => props.onRemove(pending)}
      translate={props.translate}
      Image={props.Image}
      icons={props.icons}
      classes={{
        section: joinClasses("hx-pending-connections", props.classes?.section),
        title: joinClasses("hx-pending-connections__title", props.classes?.title),
        empty: joinClasses("hx-pending-connections__empty", props.classes?.empty),
        list: joinClasses("hx-pending-connections__list", props.classes?.list),
        row: joinClasses("hx-pending-connections__row", props.classes?.row),
        selection: joinClasses("hx-pending-connections__selection", props.classes?.selection),
        image: joinClasses("hx-pending-connections__image", props.classes?.image),
        fallback: joinClasses("hx-pending-connections__fallback", props.classes?.fallback),
        imageContent: joinClasses("hx-pending-connections__image-content", props.classes?.imageContent),
        body: joinClasses("hx-pending-connections__body", props.classes?.body),
        name: joinClasses("hx-pending-connections__name", props.classes?.name),
        status: joinClasses("hx-pending-connections__status", props.classes?.status),
        error: joinClasses("hx-pending-connections__error", props.classes?.error),
        actions: joinClasses("hx-pending-connections__actions", props.classes?.actions),
        action: joinClasses("hx-pending-connections__action", props.classes?.action),
      }}
    />
  );
}
