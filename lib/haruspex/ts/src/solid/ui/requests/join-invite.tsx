import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { useT } from "../i18n/context.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { Button } from "../primitives/index.js";

// needs: authority-backed app and hub invite inspection and redemption. the source must strictly
// validate and bound invite payloads before decoding, and inspect without redeeming.
export interface JoinInviteSource {
  inspect(input: { text: string; authority: string; resource: string }): Promise<{
    authority: string;
    resource: string;
    role: string;
    join(): Promise<boolean>;
  } | null>;
}

const MAX_INPUT = 8192;

export function JoinInvite(props: { source?: JoinInviteSource; onClose(): void }) {
  const t = useT();
  const [text, setText] = createSignal("");
  const [authority, setAuthority] = createSignal("");
  const [resource, setResource] = createSignal("");
  const [preview, setPreview] = createSignal<Awaited<ReturnType<JoinInviteSource["inspect"]>>>();
  const [busy, setBusy] = createSignal(false);
  const [joining, setJoining] = createSignal(false);
  const [error, setError] = createSignal(false);
  const [done, setDone] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);
  const [camera, setCamera] = createSignal(false);
  let generation = 0;
  onMount(() => setCamera(typeof navigator.mediaDevices?.getUserMedia === "function"));
  onCleanup(() => { generation++; });
  const change = (update: () => void) => {
    generation++;
    setBusy(false);
    setPreview(undefined);
    setError(false);
    update();
  };
  const inspect = async () => {
    const source = props.source;
    const value = text().trim();
    if (!source || !value || value.length > MAX_INPUT || authority().length > MAX_INPUT || resource().length > MAX_INPUT) {
      setError(true);
      return;
    }
    const current = ++generation;
    setBusy(true);
    setError(false);
    try {
      const result = await source.inspect({ text: value, authority: authority().trim(), resource: resource().trim() });
      if (current !== generation) return;
      setPreview(result);
      setError(!result);
    } catch {
      if (current !== generation) return;
      console.error("could not inspect invitation");
      setError(true);
    } finally {
      if (current === generation) setBusy(false);
    }
  };
  const join = async () => {
    const invitation = preview();
    if (!invitation) return;
    const current = ++generation;
    setBusy(true);
    setJoining(true);
    setError(false);
    try {
      const joined = await invitation.join();
      if (current !== generation) return;
      setDone(joined);
      setError(!joined);
    } catch {
      if (current !== generation) return;
      console.error("could not join invitation");
      setError(true);
    } finally {
      if (current === generation) {
        setBusy(false);
        setJoining(false);
      }
    }
  };

  return <Screen title={t("invite-join-title")} onBack={props.onClose}>
    <Show when={done()} fallback={<>
      <p>{t("invite-join-detail")}</p>
      <Show when={!props.source}><p role="status">{t("invite-join-unavailable")}</p></Show>
      <Show when={scanning()} fallback={<>
        <label class="hx-label">{t("invite-join-input")}
          <textarea value={text()} maxLength={MAX_INPUT} disabled={joining()} onInput={event => change(() => setText(event.currentTarget.value))} />
        </label>
        <p class="hx-hint">{t("invite-join-context")}</p>
        <label class="hx-label">{t("invite-join-authority")}
          <input value={authority()} maxLength={MAX_INPUT} disabled={joining()} onInput={event => change(() => setAuthority(event.currentTarget.value))} />
        </label>
        <label class="hx-label">{t("invite-join-resource")}
          <input value={resource()} maxLength={MAX_INPUT} disabled={joining()} onInput={event => change(() => setResource(event.currentTarget.value))} />
        </label>
        <Show when={camera()} fallback={<p class="hx-hint">{t("friends-add-scan-camera-unavailable")}</p>}>
          <Button variant="secondary" disabled={joining()} onClick={() => setScanning(true)}>{t("friends-add-scan")}</Button>
        </Show>
        <Show when={error()}><p role="alert">{t("invite-join-error")}</p></Show>
        <Show when={preview()} fallback={<Button variant="primary" disabled={!props.source || !text().trim() || busy()}
          onClick={() => { void inspect(); }}>{t("invite-join-review")}</Button>}>
          {invitation => <div>
            <p>{t("invite-join-preview-authority", { authority: invitation().authority })}</p>
            <p>{t("invite-join-preview-resource", { resource: invitation().resource })}</p>
            <p>{t("invite-join-preview-role", { role: invitation().role })}</p>
            <Button variant="primary" disabled={busy()} onClick={() => { void join(); }}>{t("invite-join-confirm")}</Button>
          </div>}
        </Show>
      </>}>
        <PeerIdScanner instructions={t("invite-join-scan-instructions")} invalid={t("invite-join-scan-invalid")}
          parse={value => value.length > 0 && value.length <= MAX_INPUT ? value : null}
          onClose={() => setScanning(false)} onScan={value => {
            change(() => setText(value));
            setScanning(false);
          }} />
      </Show>
    </>}>
      <p role="status">{t("invite-join-success")}</p>
      <Button variant="secondary" onClick={props.onClose}>{t("invite-join-close")}</Button>
    </Show>
  </Screen>;
}
