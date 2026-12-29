import QrScanner from "qr-scanner";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import { logger } from "../../../log.js";
import { useT } from "../i18n/context.jsx";

const log = logger("solid.friend.peer-id");

export function PeerIdScanner(props: {
  onScan(value: string): void;
  onClose(): void;
  parse?: (value: string) => string | null;
  instructions?: string;
  invalid?: string;
}) {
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
        const text = result.data.trim();
        const key = props.parse ? props.parse(text) : (() => {
          const parsed = parsePeerKey(text);
          return parsed.ok ? parsed.peer_key : null;
        })();
        if (key === null) {
          ++attempt;
          if (current) stop(current);
          setError("invalid");
          return;
        }
        ++attempt;
        if (current) stop(current);
        props.onScan(key);
      }, { preferredCamera: "environment", returnDetailedScanResult: true });
      scanner = current;
      await current.start();
      if (!active || currentAttempt !== attempt) stop(current);
    } catch {
      if (current) stop(current);
      if (!active || currentAttempt !== attempt) return;
      log.error("scanner-start", "scanner failed");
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
      <p>{props.instructions ?? t("friends-add-scan-instructions")}</p>
      <video ref={element => { video = element; }} muted playsinline />
      <Show when={error()}>{kind => (
        <>
          <p role="alert">{kind() === "invalid" ? props.invalid ?? t("friends-add-scan-invalid") : t("friends-add-scan-camera-error")}</p>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => { void start(); }}>{t("friends-add-scan-retry")}</button>
        </>
      )}</Show>
      <button type="button" class="hx-button hx-button--secondary" onClick={props.onClose}>{t("friends-detail-cancel")}</button>
    </section>
  );
}
