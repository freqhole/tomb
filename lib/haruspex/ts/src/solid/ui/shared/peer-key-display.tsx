import { createSignal } from "solid-js";
import { useT } from "../i18n/context.jsx";

export function PeerKeyDisplay(props: { value: string }) {
  const t = useT();
  const [feedback, setFeedback] = createSignal<"copied" | "failed">();
  const short = () => props.value.length > 21 ? `${props.value.slice(0, 14)}…${props.value.slice(-6)}` : props.value;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setFeedback("copied");
    } catch (error) {
      console.error("could not copy peer id", error);
      setFeedback("failed");
    }
  };
  return (
    <div class="hx-peer-key">
      <span>{t("friends-detail-peer-id")}</span>
      <code title={props.value}>{short()}</code>
      <button type="button" class="hx-button hx-button--secondary" aria-label={t("panel-copy-peer-id")}
        onClick={() => { void copy(); }}>{t("friends-detail-copy-id")}</button>
      <span role="status">{feedback() === "copied" ? t("friends-detail-copied") : feedback() === "failed" ? t("panel-copy-failed") : ""}</span>
    </div>
  );
}
