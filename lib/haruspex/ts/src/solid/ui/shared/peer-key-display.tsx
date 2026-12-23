import { createSignal } from "solid-js";
import { useT } from "../i18n/context.jsx";

export function PeerKeyDisplay(props: { value: string; kind?: "peer-id" | "link-offer" }) {
  const t = useT();
  const [feedback, setFeedback] = createSignal<"copied" | "failed">();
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
      <span role="status">{feedback() === "copied" ? t("friends-detail-copied") : feedback() === "failed"
        ? t(props.kind === "link-offer" ? "devices-link-copy-failed" : "panel-copy-failed") : ""}</span>
    </div>
  );
}
