import { Match, Switch } from "solid-js";
import type { VersionNoticeViewModel } from "../../../panel/view-models/version-notice.js";
import { useT } from "../i18n/context.jsx";

function Notice(props: { title: string; detail: string }) {
  return (
    <aside class="hx-flow-notice" aria-label={props.title}>
      <strong>{props.title}</strong>
      <p>{props.detail}</p>
    </aside>
  );
}

export function VersionNotice(props: { notice: VersionNoticeViewModel }) {
  const t = useT();
  return (
    <Switch>
      <Match when={props.notice.kind === "update-required" && props.notice}>{notice => (
        <Notice title={t("policy-update-required")} detail={t("policy-update-required-detail", { version: notice().min })} />
      )}</Match>
      <Match when={props.notice.kind === "unsupported-extension" && props.notice}>{notice => (
        <Notice title={t("policy-unsupported")} detail={t("policy-unsupported-detail", { namespace: notice().namespace })} />
      )}</Match>
      <Match when={props.notice.kind === "deprecated"}>
        <Notice title={t("policy-older")} detail={t("policy-older-detail")} />
      </Match>
    </Switch>
  );
}
