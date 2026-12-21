import { Match, Switch } from "solid-js";
import type { VersionNoticeViewModel } from "../../../panel/view-models/version-notice.js";

export function VersionNotice(props: { notice: VersionNoticeViewModel }) {
  return (
    <Switch>
      <Match when={props.notice.kind === "update-required" && props.notice}>{notice => (
        <aside class="hx-flow-notice" aria-label="update required">
          <strong>update required</strong>
          <p>update to {notice().min} or later to work with this item. you can still read its summary below.</p>
        </aside>
      )}</Match>
      <Match when={props.notice.kind === "unsupported-extension" && props.notice}>{notice => (
        <aside class="hx-flow-notice" aria-label="unsupported extension">
          <strong>unsupported extension</strong>
          <p>this app does not support <code>{notice().namespace}</code>. the item's summary is still available.</p>
        </aside>
      )}</Match>
      <Match when={props.notice.kind === "deprecated"}>
        <aside class="hx-flow-notice" aria-label="older version">
          <strong>older version</strong>
          <p>this item still works. update when you can.</p>
        </aside>
      </Match>
    </Switch>
  );
}
