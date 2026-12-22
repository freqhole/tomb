import { Match, Show, Switch } from "solid-js";
import type { DeviceApprovalView, DeviceLinkView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";
import { InboxAppCard } from "../inbox/app-card.jsx";

export function DeviceLink(props: { model: DeviceLinkView; onRetry: () => void; onConfirm?: (ok: boolean) => void }) {
  const t = useT();
  const challenge = () => "code" in props.model && props.model;
  const compare = () => props.model.status === "compare" && props.model;
  const stopped = () => props.model.status === "stopped" && props.model;
  return (
    <section class="hx-flow" aria-label={t("devices-link-existing")}>
      <h2>{t("devices-link-existing")}</h2>
      <Show when={challenge()}>{link => (
        <>
          <p>{t("devices-link-instructions")}</p>
          <img class="hx-device-qr" src={link().qr} alt={t("devices-link-qr", { code: link().code })} />
          <p>{t("devices-matching-code")} <code class="hx-device-code">{link().code}</code></p>
          <p class="hx-flow__detail">{t("devices-expires", { when: link().expires })}</p>
        </>
      )}</Show>
      <Show when={compare()}>{link => (
        <>
          <p>{t("devices-link-words")} <code class="hx-device-code">{link().words.join(" ")}</code></p>
          <p>{t("devices-link-continue-if-same")}</p>
          <p>{t("devices-link-stop-if-refused")}</p>
          <p class="hx-flow__detail">{t("devices-expires", { when: link().expires })}</p>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onConfirm?.(true)}>{t("devices-link-words-match")}</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onConfirm?.(false)}>{t("devices-link-stop")}</button>
          </div>
        </>
      )}</Show>
      <Switch>
        <Match when={stopped()}>{model => (
          <p role="alert">{t(model().reason === "refused" ? "devices-link-stopped-refused" : "devices-link-stopped-never-connected")}</p>
        )}</Match>
        <Match when={props.model.status === "waiting"}><p role="status">{t("devices-link-waiting")}</p></Match>
        <Match when={props.model.status === "approved"}><p role="status">{t("devices-link-approved")}</p></Match>
        <Match when={props.model.status === "denied"}><p role="status">{t("devices-link-denied")}</p></Match>
        <Match when={props.model.status === "expired"}><p role="alert">{t("devices-link-expired")}</p></Match>
        <Match when={props.model.status === "failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Match>
      </Switch>
      <Show when={props.model.status === "failed" || props.model.status === "expired" || props.model.status === "denied" || props.model.status === "stopped"}>
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--primary" onClick={props.onRetry}>{t("devices-link-retry")}</button></div>
      </Show>
    </section>
  );
}

export function DeviceApproval(props: {
  model: DeviceApprovalView;
  onAction: (action: "approve" | "deny" | "security-key") => void;
}) {
  const t = useT();
  const outcome = () => {
    const status = props.model.status;
    return status === "pending" || status === "security-key" ? undefined : t(`devices-approval-${status}`);
  };
  return (
    <InboxAppCard id={props.model.device} app={t("devices-app")} title={t("devices-approval-title", { device: props.model.device })}>
      <Show when={!outcome()} fallback={<p role="status">{outcome()}</p>}>
        <p>{t("devices-approval-check")}</p>
        <p>{t("devices-matching-code")} <code class="hx-device-code">{props.model.code}</code></p>
        <p class="hx-flow__detail">{t("devices-expires", { when: props.model.expires })}</p>
        <Show when={props.model.error}><p role="alert">{props.model.error}</p></Show>
        <div class="hx-flow__actions">
          <Show when={props.model.status === "security-key"} fallback={
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("approve")}>{t("devices-approve")}</button>
          }>
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("security-key")}>{t("devices-security-key")}</button>
          </Show>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("deny")}>{t("devices-deny")}</button>
        </div>
      </Show>
    </InboxAppCard>
  );
}
