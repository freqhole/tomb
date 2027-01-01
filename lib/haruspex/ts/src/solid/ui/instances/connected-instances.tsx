import { createSignal, For, Show } from "solid-js";
import type { ConnectedInstancesView } from "../../../panel/view-models/instances.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";

export function ConnectedInstances(props: { model: ConnectedInstancesView; onRemove: (id: string) => void }) {
  const t = useT();
  const date = useDateFormatter();
  const [removing, setRemoving] = createSignal<string>();
  return (
    <section class="hx-flow" aria-label={t("instances-connected")}>
      <h2>{t("instances-connected")}</h2>
      <p>{t("instances-connected-detail")}</p>
      <Show when={props.model.instances.length} fallback={<p>{t("instances-connected-empty")}</p>}>
        <ul class="hx-flow__list"><For each={props.model.instances}>{instance => (
          <li class="hx-flow__stack">
            <h3>{instance.name}</h3>
            <p class="hx-flow__detail">
              <Show when={instance.lastSeen} fallback={t("devices-not-seen")}>{seen => (
                <time dateTime={seen().dateTime}>{t("devices-last-seen", { when: date(seen().dateTime) || seen().label })}</time>
              )}</Show>
            </p>
            <Show when={instance.accepts.length} fallback={<p>{t("instances-accepts-none")}</p>}>
              <p>{t("instances-accepts")}</p>
              <ul><For each={instance.accepts}>{rule => <li>{t("instances-group-and-issuer", { group: rule.group.name, issuer: rule.issuer.name })}</li>}</For></ul>
            </Show>
            <Show when={removing() === instance.id} fallback={
              <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--danger" aria-label={t("instances-remove-instance", { name: instance.name })}
                onClick={() => setRemoving(instance.id)}>{t("devices-remove")}</button></div>
            }>
              <ConfirmRemoval name={instance.name} detail={t("instances-remove-instance-detail")}
                onCancel={() => setRemoving(undefined)} onConfirm={() => { setRemoving(undefined); props.onRemove(instance.id); }} />
            </Show>
          </li>
        )}</For></ul>
      </Show>
    </section>
  );
}
