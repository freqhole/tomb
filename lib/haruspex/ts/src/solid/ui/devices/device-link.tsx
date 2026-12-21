import { Match, Show, Switch } from "solid-js";
import type { DeviceApprovalView, DeviceLinkView } from "../../../panel/view-models/devices.js";
import { InboxAppCard } from "../inbox/app-card.jsx";

export function DeviceLink(props: { model: DeviceLinkView; onRetry: () => void }) {
  const challenge = () => "code" in props.model && props.model;
  return (
    <section class="hx-flow" aria-label="link to an existing identity">
      <h2>link to an existing identity</h2>
      <Show when={challenge()}>{link => (
        <>
          <p>on a device that already uses this identity, scan this QR code or enter the code below.</p>
          <img class="hx-device-qr" src={link().qr} alt={`link QR code, matching code ${link().code}`} />
          <p>matching code: <code class="hx-device-code">{link().code}</code></p>
          <p class="hx-flow__detail">expires {link().expires}</p>
        </>
      )}</Show>
      <Switch>
        <Match when={props.model.status === "waiting"}><p role="status">waiting for your other device to approve</p></Match>
        <Match when={props.model.status === "approved"}><p role="status">device linked; you can use the same identity here</p></Match>
        <Match when={props.model.status === "denied"}><p role="status">your other device denied the request</p></Match>
        <Match when={props.model.status === "expired"}><p role="alert">this link expired</p></Match>
        <Match when={props.model.status === "failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Match>
      </Switch>
      <Show when={props.model.status === "failed" || props.model.status === "expired" || props.model.status === "denied"}>
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--primary" onClick={props.onRetry}>get a new code</button></div>
      </Show>
    </section>
  );
}

export function DeviceApproval(props: {
  model: DeviceApprovalView;
  onAction: (action: "approve" | "deny" | "security-key") => void;
}) {
  const actionable = () => props.model.status === "pending" || props.model.status === "security-key";
  return (
    <InboxAppCard id={props.model.device} app="devices" title={`link ${props.model.device}?`}>
      <Show when={actionable()} fallback={<p role="status">link {props.model.status}</p>}>
        <p>only approve if this short code matches the one on your other device.</p>
        <p>matching code: <code class="hx-device-code">{props.model.code}</code></p>
        <p class="hx-flow__detail">expires {props.model.expires}</p>
        <Show when={props.model.error}><p role="alert">{props.model.error}</p></Show>
        <div class="hx-flow__actions">
          <Show when={props.model.status === "security-key"} fallback={
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("approve")}>approve link</button>
          }>
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("security-key")}>use your security key</button>
          </Show>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("deny")}>deny link</button>
        </div>
      </Show>
    </InboxAppCard>
  );
}
