import { createEffect, createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import QRCode from "qrcode";
import { useT } from "../i18n/context.jsx";
import { Loading } from "../primitives/loading/index.js";

export function PeerKeyDisplay(props: { value: string; kind?: "peer-id" | "link-offer"; inlineQr?: boolean }) {
  const t = useT();
  const [feedback, setFeedback] = createSignal<"copied" | "failed">();
  const [qrOpen, setQrOpen] = createSignal(false);
  const [qrImage, setQrImage] = createSignal("");
  const [qrFailed, setQrFailed] = createSignal(false);
  const qrId = createUniqueId();
  let qrButton: HTMLButtonElement | undefined;
  createEffect(() => {
    if (!qrOpen() && !props.inlineQr) return;
    const value = props.value;
    let active = true;
    setQrImage("");
    setQrFailed(false);
    void QRCode.toDataURL(value, { errorCorrectionLevel: props.inlineQr ? "H" : "M", margin: 4, width: 256 }).then(
      image => { if (active) setQrImage(image); },
      () => {
        if (active) setQrFailed(true);
      },
    );
    onCleanup(() => { active = false; });
  });
  const closeQr = () => {
    setQrOpen(false);
    qrButton?.focus();
  };
  const image = () => <Show when={qrImage()} fallback={
    qrFailed() ? <p role="alert">{t("panel-peer-id-qr-error")}</p> : <Loading />
  }>{src => <img src={src()} class={props.inlineQr ? "hx-device-qr" : undefined}
    alt={t(props.kind === "link-offer" ? "devices-link-offer-qr" : "panel-peer-id-qr-title")} width="256" height="256" />}</Show>;
  const short = () => props.kind !== "link-offer" && props.value.length > 21
    ? `${props.value.slice(0, 14)}…${props.value.slice(-6)}` : props.value;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setFeedback("copied");
    } catch (error) {
      console.error("could not copy value", error);
      setFeedback("failed");
    }
  };
  return (
    <div class={props.kind === "link-offer" ? "hx-peer-key hx-peer-key--offer" : "hx-peer-key"}>
      <span>{t(props.kind === "link-offer" ? "devices-link-offer" : "friends-detail-peer-id")}</span>
      <code title={props.value}>{short()}</code>
      <button type="button" class="hx-button hx-button--secondary"
        aria-label={t(props.kind === "link-offer" ? "devices-link-copy" : "panel-copy-peer-id")}
        onClick={() => { void copy(); }}>{t(props.kind === "link-offer" ? "devices-link-copy" : "friends-detail-copy-id")}</button>
      <Show when={props.inlineQr}><div class="hx-peer-key__qr">{image()}</div></Show>
      <Show when={props.kind !== "link-offer" && !props.inlineQr}>
        <button ref={element => { qrButton = element; }} type="button" class="hx-button hx-button--secondary"
          aria-expanded={qrOpen()} aria-controls={qrOpen() ? qrId : undefined}
          onClick={() => setQrOpen(!qrOpen())}>{t("panel-peer-id-qr")}</button>
        <Show when={qrOpen()}>
          <div id={qrId} class="hx-peer-key__qr" role="region" aria-label={t("panel-peer-id-qr-title")}
            ref={element => {
              if (typeof element.showPopover !== "function") return;
              element.setAttribute("popover", "auto");
              queueMicrotask(() => { if (element.isConnected) element.showPopover(); });
            }}
            on:toggle={event => { if (event.newState === "closed") setQrOpen(false); }}
            onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); closeQr(); } }}>
            <p>{t("panel-peer-id-qr-detail")}</p>
            {image()}
            <button type="button" class="hx-button hx-button--secondary" onClick={closeQr}>{t("panel-peer-id-qr-close")}</button>
          </div>
        </Show>
      </Show>
      <span role="status">{feedback() === "copied" ? t("friends-detail-copied") : feedback() === "failed"
        ? t(props.kind === "link-offer" ? "devices-link-copy-failed" : "panel-copy-failed") : ""}</span>
    </div>
  );
}
