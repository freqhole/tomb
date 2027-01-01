import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { logger } from "../../../log.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { Button } from "../primitives/index.js";

const log = logger("solid.request.join-invite");

export interface JoinInviteSource {
  /** decodes only the pasted or scanned text, without checking with the authority. */
  inspect(text: string): Promise<{
    /** the inviter's card, when the invite carries one. */
    inviter?: PersonView;
    /** the app name carried by the link, if any. */
    resource?: string;
    /** local app name for button and outcome copy when the link has no name. */
    resourceName?: string;
    /** set when the host app is known and differs from the invite's app. */
    otherApp?: boolean;
    /** optional display-only title hint from the invite. */
    otherAppName?: string;
    /**
     * joining only grants app access. "waiting": the app could not be reached,
     * so the opened text is kept on this device.
     */
    join(options: { befriend: false }): Promise<boolean | "waiting" |
      { status: "joined"; role: string; storageCleanupFailed?: boolean } |
      { status: "used" | "expired" | "revoked" }>;
  } | null>;
}

const MAX_INPUT = 8192;

/** `text` fills the box, for example from an opened link, and previews it; previewing never joins. */
export function JoinInvite(props: { source?: JoinInviteSource; text?: string; onClose(outcome?: "joined" | "waiting", text?: string): void }) {
  const t = useT();
  const [text, setText] = createSignal(props.text ?? "");
  const [preview, setPreview] = createSignal<Awaited<ReturnType<JoinInviteSource["inspect"]>>>();
  const [busy, setBusy] = createSignal(false);
  const [joining, setJoining] = createSignal(false);
  const [error, setError] = createSignal(false);
  const [rejection, setRejection] = createSignal<"used" | "expired" | "revoked">();
  const [done, setDone] = createSignal<"joined" | "waiting">();
  const [grantedRole, setGrantedRole] = createSignal<string>();
  const [storageCleanupFailed, setStorageCleanupFailed] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);
  const [camera, setCamera] = createSignal(false);
  const resource = () => preview()?.resource ?? preview()?.resourceName ?? t("apps-kind");
  let generation = 0;
  onMount(() => setCamera(typeof navigator.mediaDevices?.getUserMedia === "function"));
  onCleanup(() => { generation++; });
  const change = (update: () => void) => {
    generation++;
    setBusy(false);
    setPreview(undefined);
    setRejection(undefined);
    setError(false);
    update();
  };
  const inspect = async () => {
    const source = props.source;
    const value = text().trim();
    if (!source || !value || value.length > MAX_INPUT) {
      setError(true);
      return;
    }
    const current = ++generation;
    setBusy(true);
    setError(false);
    try {
      const result = await source.inspect(value);
      if (current !== generation) return;
      setPreview(result);
      setError(!result);
    } catch {
      if (current !== generation) return;
      log.error("inspect", "invitation inspection failed");
      setError(true);
    } finally {
      if (current === generation) setBusy(false);
    }
  };
  onMount(() => { if (text() && props.source) void inspect(); });
  const join = async () => {
    const invitation = preview();
    if (!invitation || invitation.otherApp || rejection() || busy()) return;
    const current = ++generation;
    setBusy(true);
    setJoining(true);
    setError(false);
    try {
      const joined = await invitation.join({ befriend: false });
      if (current !== generation) return;
      if (typeof joined === "object" && joined.status !== "joined") {
        setRejection(joined.status);
      } else {
        setGrantedRole(typeof joined === "object" ? joined.role : undefined);
        setStorageCleanupFailed(typeof joined === "object" && !!joined.storageCleanupFailed);
        setDone(joined === "waiting" ? "waiting" : joined ? "joined" : undefined);
        setError(!joined);
      }
    } catch {
      if (current !== generation) return;
      log.error("redeem", "invitation redemption failed");
      setError(true);
    } finally {
      if (current === generation) {
        setBusy(false);
        setJoining(false);
      }
    }
  };

  return <Screen title={t("invite-join-title")} onBack={() => props.onClose(done(), text())}>
    <Show when={done()} fallback={<>
      <Show when={!props.source}><p role="status">{t("invite-join-unavailable")}</p></Show>
      <Show when={scanning()} fallback={<>
        <label class="hx-label">{t("invite-join-input")}
          <textarea value={text()} placeholder={t("invite-join-placeholder")} maxLength={MAX_INPUT} disabled={joining()} onInput={event => change(() => setText(event.currentTarget.value))} />
        </label>
        <Show when={!camera()}><p class="hx-hint">{t("friends-add-scan-camera-unavailable")}</p></Show>
        <Show when={error()}><p role="alert">{t("invite-join-error")}</p></Show>
        <Show when={preview()} fallback={<div class="hx-actions">
          <Show when={camera()}><Button variant="secondary" onClick={() => setScanning(true)}>{t("friends-add-scan")}</Button></Show>
          <Button variant="primary" disabled={!props.source || !text().trim() || busy()} onClick={() => { void inspect(); }}>{t("invite-join-review")}</Button>
        </div>}>
          {invitation => {
            const blocked = () => {
              const { otherApp, otherAppName } = invitation();
              const status = rejection();
              if (otherApp) return otherAppName ? t("invite-join-other-app", { app: otherAppName }) : t("invite-join-other-app-generic");
              return status && t(`invite-join-${status}-generic`);
            };
            return <div class="hx-join-invite__preview">
              <p class="hx-hint">{t("invite-join-unverified")}</p>
              <Show when={invitation().resource}>{name => <p><i>{name()}</i></p>}</Show>
              <Show when={invitation().inviter}>{person => <><p>{t("invite-join-preview-from")}</p><PersonRow person={person()} /></>}</Show>
              <Show when={blocked()} fallback={
                <Button variant="primary" disabled={busy()} onClick={() => { void join(); }}>{t("invite-join-confirm", { resource: resource() })}</Button>
              }>{reason => <p role="alert">{reason()}</p>}</Show>
            </div>;
          }}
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
      <p role="status">{done() === "waiting"
        ? t("invite-join-waiting", { resource: resource() })
        : grantedRole() ? t("invite-join-success", { resource: resource(), role: grantedRole()! })
          : t("invite-join-success-generic", { resource: resource() })}</p>
      <Show when={storageCleanupFailed()}><p role="alert">{t("invite-join-cleanup-failed")}</p></Show>
      <Button variant="secondary" onClick={() => props.onClose(done(), text())}>{t("invite-join-close")}</Button>
    </Show>
  </Screen>;
}
