import { For, Show } from "solid-js";
import type { ConnectedAppView, ConsentRequestView } from "../../../panel/view-models/consent.js";
import { EmptyState } from "../shared/empty-state.jsx";

const outcomes = {
  granted: "access granted",
  "read-only": "read-only access granted",
  declined: "request declined",
  expired: "request expired; the app can ask again",
};

export function AppConsent(props: {
  request: ConsentRequestView;
  onDecision: (decision: "granted" | "read-only" | "declined") => void;
}) {
  const outcome = () => {
    const status = props.request.status;
    return status === "pending" ? undefined : outcomes[status];
  };
  return (
    <section class="hx-flow" aria-label="app consent">
      <h2>{props.request.app} is asking for access</h2>
      <p>{props.request.reason}</p>
      <p>read: {props.request.read.join(", ") || "nothing"}</p>
      <p>change: {props.request.write.join(", ") || "nothing"}</p>
      <p class="hx-flow__detail">expires {props.request.expires}</p>
      <Show when={props.request.status === "pending"} fallback={<p role="status">{outcome()}</p>}>
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--primary" onClick={() => props.onDecision("granted")}>grant access</button>
          <Show when={props.request.read.length && props.request.write.length}>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("read-only")}>read only</button>
          </Show>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("declined")}>decline</button>
        </div>
      </Show>
    </section>
  );
}

export function ConnectedApps(props: { apps: readonly ConnectedAppView[]; onRevoke: (id: string) => void }) {
  return (
    <section class="hx-flow" aria-label="connected apps">
      <h2>connected apps</h2>
      <Show when={props.apps.length} fallback={<EmptyState title="no connected apps" detail="apps you give access to will appear here." />}>
        <ul class="hx-flow__list">
          <For each={props.apps}>{app => (
            <li class="hx-flow__row">
              <div>
                <strong>{app.app}</strong>
                <p>read: {app.read.join(", ") || "nothing"}</p>
                <p>change: {app.write.join(", ") || "nothing"}</p>
                <p class="hx-flow__detail">expires {app.expires}</p>
              </div>
              <button type="button" class="hx-button hx-button--danger" aria-label={`revoke ${app.app}`} onClick={() => props.onRevoke(app.id)}>revoke</button>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}
