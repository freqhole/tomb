import { useT } from "../i18n/context.jsx";

// needs: peer.devices
export function RulesTooNewNotice(props: { onCheckUpdate: () => void }) {
  const t = useT();
  return (
    <aside class="hx-flow-notice" aria-label={t("devices-rules-title")}>
      <p role="note">{t("devices-rules-detail")}</p>
      <button type="button" class="hx-button hx-button--primary" onClick={props.onCheckUpdate}>{t("devices-rules-update")}</button>
    </aside>
  );
}
