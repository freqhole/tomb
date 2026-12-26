import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import type { BootstrapOffer } from "../../../peer/bootstrap/bootstrap.js";
import type { DeviceApprovalView, DeviceLinkView } from "../../../panel/view-models/devices.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { InboxAppCard } from "../inbox/app-card.jsx";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

type DeviceLinkProps =
  | { model: DeviceLinkView; challengeOffer?: { text: string; expiresAt: number }; onRetry: () => void; onConfirm?: (ok: boolean) => void }
  | { offer: BootstrapOffer; onCancel: () => void; onConfirm: (ok: boolean) => void };

export function DeviceLink(props: DeviceLinkProps) {
  return "offer" in props ? <OpenLinkOffer {...props} /> : <DeviceLinkState {...props} />;
}

function OpenLinkOffer(props: Extract<DeviceLinkProps, { offer: BootstrapOffer }>) {
  const t = useT();
  const [answered, setAnswered] = createSignal(false);
  const comparing = () => props.offer.phase === "comparing_code" && !answered() && props.offer.words;
  return (
    <section class="hx-flow" aria-label={t("devices-link-existing")}>
      <h2>{t("devices-link-existing")}</h2>
      <p>{t("devices-link-share-offer")}</p>
      <PeerKeyDisplay value={props.offer.text} kind="link-offer" />
      <Show when={!comparing()}><p role="status">{t("devices-link-waiting")}</p></Show>
      <Show when={comparing()}>
        {words => (
          <>
            <p>{t("devices-link-words")} <code class="hx-device-code">{words().join(" ")}</code></p>
            <p>{t("devices-link-continue-if-same")}</p>
            <p>{t("devices-link-stop-if-refused")}</p>
            <div class="hx-actions">
              <button type="button" class="hx-button hx-button--secondary" onClick={() => { setAnswered(true); props.onConfirm(false); }}>{t("devices-link-stop")}</button>
              <button type="button" class="hx-button hx-button--primary" onClick={() => { setAnswered(true); props.onConfirm(true); }}>{t("devices-link-words-match")}</button>
            </div>
          </>
        )}
      </Show>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--secondary" onClick={props.onCancel}>{t("devices-link-cancel")}</button>
      </div>
    </section>
  );
}

function DeviceLinkState(props: Extract<DeviceLinkProps, { model: DeviceLinkView }>) {
  const t = useT();
  const date = useDateFormatter();
  const challenge = () => "code" in props.model && props.model;
  const compare = () => props.model.status === "compare" && props.model;
  const stopped = () => props.model.status === "stopped" && props.model;
  const [now, setNow] = createSignal(Date.now());
  const remaining = () => props.challengeOffer
    ? Math.max(0, Math.ceil((props.challengeOffer.expiresAt - now()) / 1000)) : undefined;
  const expired = () => !!challenge() && remaining() === 0;
  createEffect(() => {
    const expiry = props.challengeOffer?.expiresAt;
    if (!challenge() || expiry === undefined) return;
    setNow(Date.now());
    if (Date.now() >= expiry) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= expiry) clearInterval(timer);
    }, 1000);
    onCleanup(() => clearInterval(timer));
  });
  return (
    <section class="hx-flow" aria-label={t("devices-link-existing")}>
      <h2>{t("devices-link-existing")}</h2>
      <Show when={!expired() && challenge()}>{link => (
        <>
          <Show when={props.challengeOffer} fallback={<>
            <p>{t(link().qr ? "devices-link-instructions" : "devices-link-instructions-text")}</p>
            <Show when={link().qr}>{qr => <img class="hx-device-qr" src={qr()} alt={t("devices-link-qr", { code: link().code })} />}</Show>
          </>}>{offer => <>
            <p>{t("devices-link-share-with-new")}</p>
            <PeerKeyDisplay value={offer().text} kind="link-offer" inlineQr />
            <p role="timer">{t("devices-link-countdown", { seconds: remaining()! })}</p>
          </>}</Show>
          <p>{t("devices-matching-code")} <code class="hx-device-code">{link().code}</code></p>
          <Show when={link().expires}>{expires => <p class="hx-flow__detail">{t("devices-expires", { when: date(expires()) || expires() })}</p>}</Show>
        </>
      )}</Show>
      <Show when={compare()}>{link => (
        <>
          <p>{t("devices-link-words")} <code class="hx-device-code">{link().words.join(" ")}</code></p>
          <p>{t("devices-link-continue-if-same")}</p>
          <p>{t("devices-link-stop-if-refused")}</p>
          <Show when={link().expires}>{expires => <p class="hx-flow__detail">{t("devices-expires", { when: date(expires()) || expires() })}</p>}</Show>
          <div class="hx-actions">
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onConfirm?.(false)}>{t("devices-link-stop")}</button>
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onConfirm?.(true)}>{t("devices-link-words-match")}</button>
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
        <Match when={props.model.status === "expired" || expired()}><p role="alert">{t("devices-link-expired")}</p></Match>
        <Match when={props.model.status === "failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Match>
      </Switch>
      <Show when={expired() || props.model.status === "failed" || props.model.status === "expired" || props.model.status === "denied" || props.model.status === "stopped"}>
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
  const date = useDateFormatter();
  const outcome = () => {
    const status = props.model.status;
    return status === "pending" || status === "security-key" ? undefined : t(`devices-approval-${status}`);
  };
  return (
    <InboxAppCard id={props.model.device} app={t("devices-app")} title={t("devices-approval-title", { device: props.model.device })}>
      <Show when={!outcome()} fallback={<p role="status">{outcome()}</p>}>
        <p>{t("devices-approval-check")}</p>
        <p>{t("devices-matching-code")} <code class="hx-device-code">{props.model.code}</code></p>
        <p class="hx-flow__detail">{t("devices-expires", { when: date(props.model.expires) || props.model.expires })}</p>
        <Show when={props.model.error}><p role="alert">{props.model.error}</p></Show>
        <div class="hx-actions">
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("deny")}>{t("devices-deny")}</button>
          <Show when={props.model.status === "security-key"} fallback={
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("approve")}>{t("devices-approve")}</button>
          }>
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("security-key")}>{t("devices-security-key")}</button>
          </Show>
        </div>
      </Show>
    </InboxAppCard>
  );
}
