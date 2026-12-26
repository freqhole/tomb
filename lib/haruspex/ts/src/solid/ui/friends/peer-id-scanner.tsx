import QrScanner from "qr-scanner";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import { useT } from "../i18n/context.jsx";

export function PeerIdScanner(props: { onScan(value: string): void; onClose(): void }) {
  const t = useT();
  const [error, setError] = createSignal<"camera" | "invalid">();
  let video!: HTMLVideoElement;
  let scanner: QrScanner | undefined;
  let active = true;
  let attempt = 0;

  const stop = (current: QrScanner) => {
    current.stop();
    current.destroy();
  };
  const start = async () => {
    const currentAttempt = ++attempt;
    if (scanner) stop(scanner);
    setError(undefined);
    let current: QrScanner | undefined;
    try {
      current = new QrScanner(video, result => {
        if (!active || currentAttempt !== attempt) return;
        const key = parsePeerKey(result.data.trim());
        if (!key.ok) {
          ++attempt;
          if (current) stop(current);
          setError("invalid");
          return;
        }
        ++attempt;
        if (current) stop(current);
        props.onScan(key.peer_key);
      }, { preferredCamera: "environment", returnDetailedScanResult: true });
      scanner = current;
      await current.start();
      if (!active || currentAttempt !== attempt) stop(current);
    } catch (cause) {
      if (current) stop(current);
      if (!active || currentAttempt !== attempt) return;
      console.error("could not start peer id scanner", cause);
      setError("camera");
    }
  };

  onMount(() => { void start(); });
  onCleanup(() => {
    active = false;
    ++attempt;
    if (scanner) stop(scanner);
  });

  return (
    <section class="hx-peer-id-scanner" aria-label={t("friends-add-scan")}>
      <p>{t("friends-add-scan-instructions")}</p>
      <video ref={element => { video = element; }} muted playsinline />
      <Show when={error()}>{kind => (
        <>
          <p role="alert">{t(kind() === "invalid" ? "friends-add-scan-invalid" : "friends-add-scan-camera-error")}</p>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => { void start(); }}>{t("friends-add-scan-retry")}</button>
        </>
      )}</Show>
      <button type="button" class="hx-button hx-button--secondary" onClick={props.onClose}>{t("friends-detail-cancel")}</button>
    </section>
  );
}
