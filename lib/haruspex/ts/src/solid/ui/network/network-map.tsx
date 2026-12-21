import { createMemo, createUniqueId, For, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { heldByPeer, hop, type NetworkTraceView } from "./trace-view.js";

export function NetworkMap(props: {
  view: NetworkTraceView;
  selectedItem?: string;
  onSelectItem: (id: string) => void;
}) {
  const t = useT();
  const arrow = createUniqueId();
  const holdings = createMemo(() => heldByPeer(props.view.events));
  const points = createMemo(() => props.view.peers.map((peer, index, peers) => {
    const angle = Math.PI * (2 * index / peers.length - (peers.length === 2 ? 0 : 0.5));
    return { id: peer.id, x: 160 + 106 * Math.cos(angle), y: 92 + 56 * Math.sin(angle) };
  }));
  const hops = createMemo(() => props.view.events.filter(entry => hop(entry)).slice(-12));
  return (
    <section class="hx-network__panel" aria-label={t("network-map")}>
      <h3>{t("network-map")}</h3>
      <svg class="hx-network__graph" viewBox="0 0 320 184" aria-hidden="true">
        <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
          <path d="M0 0 L7 3.5 L0 7 Z" />
        </marker></defs>
        <For each={hops()}>{entry => {
          const endpoints = createMemo(() => {
            const [from, to] = hop(entry)?.map(id => points().find(point => point.id === id)) ?? [];
            if (!from || !to || from === to) return undefined;
            const angle = Math.atan2(to.y - from.y, to.x - from.x);
            const dx = Math.cos(angle), dy = Math.sin(angle);
            return { x1: from.x + 14 * dx - 4 * dy, y1: from.y + 14 * dy + 4 * dx, x2: to.x - 14 * dx - 4 * dy, y2: to.y - 14 * dy + 4 * dx };
          });
          return <Show when={endpoints()}>{line => (
            <line {...line()} marker-end={`url(#${arrow})`} data-kind={entry.event.kind} />
          )}</Show>;
        }}</For>
        <For each={props.view.peers}>{(peer, index) => (
          <g transform={`translate(${points()[index()].x},${points()[index()].y})`}>
            <circle r="8" data-online={peer.online} />
            <text y="25" text-anchor="middle">{peer.name}</text>
          </g>
        )}</For>
      </svg>
      <ul class="hx-network__peers">
        <For each={props.view.peers}>{peer => (
          <li data-online={peer.online}>
            <strong>{peer.name}</strong>{" "}{t(peer.online ? "network-online" : "network-offline")}
            <Show when={holdings().get(peer.id)?.size}>
              <div>{t("network-relay-items")}</div>
              <div class="hx-network__items">
                <For each={[...(holdings().get(peer.id)?.values() ?? [])]}>{item => (
                  <button type="button" data-item={item.item} aria-pressed={props.selectedItem === item.item}
                    title={t("network-highlight-item", { id: item.item })} onClick={() => props.onSelectItem(item.item)}>
                    {t("network-item-ref", { id: item.item.length > 32 ? item.item.slice(0, 12) : item.item })}
                  </button>
                )}</For>
              </div>
            </Show>
          </li>
        )}</For>
      </ul>
    </section>
  );
}
