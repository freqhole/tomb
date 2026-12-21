import { For, Match, Show, Switch } from "solid-js";
import type { IdentityMoveView } from "../../../panel/view-models/devices.js";

export function IdentityMove(props: { model: IdentityMoveView; onDecision: (decision: "accept" | "decline") => void }) {
  return (
    <section class="hx-flow" aria-label="link an identity">
      <h2>link to an existing identity</h2>
      <p>link <strong>{props.model.from}</strong> into <strong>{props.model.to}</strong>. both sides need to agree.</p>
      <div>
        <h3>moves automatically</h3>
        <ul><For each={props.model.moves}>{item => <li>{item}</li>}</For></ul>
      </div>
      <Show when={props.model.asksAdmin.length}>
        <div class="hx-flow-notice">
          <h3>needs an admin's approval</h3>
          <p>these roles do not carry over until an admin approves.</p>
          <ul><For each={props.model.asksAdmin}>{item => <li>{item}</li>}</For></ul>
        </div>
      </Show>
      <Switch>
        <Match when={props.model.status === "review"}>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onDecision("accept")}>
              {props.model.side === "source" ? "request to link" : "accept link"}
            </button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("decline")}>decline</button>
          </div>
        </Match>
        <Match when={props.model.status === "waiting"}>
          <p role="status">{props.model.side === "source" ? "waiting for the existing identity to accept" : "waiting for the other identity to request the link"}</p>
        </Match>
        <Match when={props.model.status === "linked"}><p role="status">identities linked</p></Match>
        <Match when={props.model.status === "declined"}><p role="status">link declined; the identities stay separate</p></Match>
      </Switch>
    </section>
  );
}
