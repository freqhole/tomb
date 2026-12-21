import { Match, Show, Switch } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";

export function BackupRecovery(props: {
  model: BackupRecoveryView;
  onAction: (action: "create" | "saved" | "open-restore" | "cancel-restore") => void;
  onCopy: (code: string) => void;
  onRestore: (code: string) => void;
  copyStatus?: string;
}) {
  return (
    <section class="hx-flow" aria-label="backup and recovery">
      <h2>sealed backup</h2>
      <Switch>
        <Match when={props.model.status === "missing" || props.model.status === "create-failed"}>
          <p>your backup is encrypted on this device before it leaves. you need the recovery code to open it.</p>
          <p class="hx-flow-notice">if you lose every device without a backup, you'll need to start a fresh identity and add your friends again.</p>
          <Show when={props.model.status === "create-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("create")}>create sealed backup</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("open-restore")}>restore with a code</button>
          </div>
        </Match>
        <Match when={props.model.status === "creating"}><p role="status">creating sealed backup</p></Match>
        <Match when={props.model.status === "show-code" && props.model}>{model => (
          <>
            <p>save this recovery code somewhere safe. it won't be shown again.</p>
            <code class="hx-device-code">{model().code}</code>
            <div class="hx-flow__actions">
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onCopy(model().code)}>copy recovery code</button>
              <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("saved")}>i saved it</button>
            </div>
            <Show when={props.copyStatus}><p role="status">{props.copyStatus}</p></Show>
          </>
        )}</Match>
        <Match when={props.model.status === "saved"}><p role="status">backup saved; keep your recovery code safe</p></Match>
        <Match when={props.model.status === "restore" || props.model.status === "restore-failed"}>
          <p>enter your recovery code to open the backup and restore your identity on this device.</p>
          <Show when={props.model.status === "restore-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
          <form onSubmit={event => {
            event.preventDefault();
            const code = new FormData(event.currentTarget).get("code");
            if (typeof code === "string" && code.trim()) {
              event.currentTarget.reset();
              props.onRestore(code.trim());
            }
          }}>
            <label>recovery code
              <input type="password" name="code" autocomplete="off" spellcheck={false} required pattern={".*\\S.*"} />
            </label>
            <div class="hx-flow__actions">
              <button type="submit" class="hx-button hx-button--primary">restore identity</button>
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-restore")}>cancel</button>
            </div>
          </form>
        </Match>
        <Match when={props.model.status === "restoring"}><p role="status">restoring identity</p></Match>
        <Match when={props.model.status === "restored"}><p role="status">identity restored</p></Match>
      </Switch>
    </section>
  );
}
