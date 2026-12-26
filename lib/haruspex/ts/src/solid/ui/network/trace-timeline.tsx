import { createEffect, For, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { itemIds, type NetworkTraceEntry, type NetworkTraceView } from "./trace-view.js";

function eventText(t: ReturnType<typeof useT>, { peer, event }: NetworkTraceEntry, name: (id: string) => string) {
  const actor = name(peer);
  switch (event.kind) {
    case "dial_failed": return t("network-event-dial-failed", { actor, target: name(event.to), reason: event.reason });
    case "sent": return t("network-event-sent", { actor, target: name(event.to), what: event.what });
    case "handed_to_relay": return t("network-event-handed-to-relay", { actor, relay: name(event.relay), result: event.result });
    case "held": return t("network-event-held", { actor, source: name(event.from), target: name(event.target) });
    case "delivered": return t("network-event-delivered", { actor, other: name(event.peer), count: event.items.length, direction: event.direction });
    case "taken": return t("network-event-taken", { actor, target: name(event.peer), count: event.items.length });
    case "retried": return t("network-event-retried", { actor, target: name(event.to), attempt: event.attempt });
    case "expired": return t("network-event-expired", { actor });
    case "dropped": return t("network-event-dropped", { actor, source: name(event.peer), code: event.code });
    case "presence": return t("network-event-presence", { actor, subject: name(event.peer), online: event.online ? "online" : "offline" });
    default: return t("network-event-unknown", { actor });
  }
}

export function TraceTimeline(props: {
  view: NetworkTraceView;
  selectedItem?: string;
  onSelectItem: (id: string) => void;
}) {
  const t = useT();
  let list: HTMLOListElement | undefined;
  let follow = true;
  createEffect(() => {
    if (!props.view.events.length) follow = true;
    if (follow && list) list.scrollTop = list.scrollHeight;
  });
  return (
    <section class="hx-network__panel" aria-label={t("network-timeline")}>
      <h3>{t("network-timeline")}</h3>
      <Show when={props.view.events.length} fallback={<p>{t("network-no-events")}</p>}>
        <ol class="hx-network__timeline" ref={element => { list = element; }} tabIndex={0} aria-label={t("network-timeline")}
          onScroll={event => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            follow = scrollHeight - scrollTop - clientHeight < 8;
          }}>
          <For each={props.view.events}>{entry => {
            const { event } = entry;
            const ids = itemIds(event);
            const time = new Date(event.at).toISOString();
            return (
              <li data-kind={event.kind} data-peer={entry.peer} data-highlighted={ids.includes(props.selectedItem ?? "")}
                data-result={event.kind === "handed_to_relay" ? event.result : event.kind === "dropped" ? event.code : undefined}>
                <time dateTime={time}>{t("network-time", { date: time.slice(0, 10), time: time.slice(11, -1) })}</time>
                <div>{eventText(t, entry, id => props.view.peers.find(peer => peer.id === id)?.name ?? id)}</div>
                <div class="hx-network__items">
                  <For each={ids}>{id => (
                    <button type="button" data-item={id} aria-pressed={props.selectedItem === id} title={t("network-highlight-item", { id })}
                      onClick={() => props.onSelectItem(id)}>{t("network-item-ref", { id: id.length > 32 ? id.slice(0, 12) : id })}</button>
                  )}</For>
                </div>
              </li>
            );
          }}</For>
        </ol>
      </Show>
    </section>
  );
}
