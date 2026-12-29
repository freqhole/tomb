import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { logger } from "../../../log.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { Button, Checkbox } from "../primitives/index.js";
import type { AppInviteStatus } from "../apps/app-directory.js";

const log = logger("solid.request.join-invite");

export interface JoinInviteSource {
  /** reads what the pasted or scanned text offers; the person never supplies anything else. */
  inspect(text: string): Promise<{
    /** the inviter's card, when the invite carries one. */
    inviter?: PersonView;
    resource: string;
    role?: string;
    /** the invite as the authority last reported it; absent reads as open. only an open invite can be used. */
    status?: AppInviteStatus;
    /** the inviter is already a friend, so there is nothing to offer. */
    friend?: boolean;
    /** set when the host app is known and differs from the invite's app. */
    otherApp?: boolean;
    /** optional display-only title hint from the invite. */
    otherAppName?: string;
    /**
     * `befriend` also asks the inviter to be friends; off unless the person ticks it. "waiting": the app
     * could not be reached, so the opened text is kept on this device.
     */
    join(options: { befriend: boolean }): Promise<boolean | "waiting" |
      { status: "joined"; role: string; storageCleanupFailed?: boolean; friendRequestFailed?: boolean } |
      { status: "used" | "expired" | "revoked" }>;
  } | null>;
}

const MAX_INPUT = 8192;

/** `text` fills the box, for example from an opened link, and previews it; previewing never joins. */
export function JoinInvite(props: { source?: JoinInviteSource; text?: string; onClose(outcome?: "joined" | "waiting", text?: string): void }) {
  const t = useT();
  const [text, setText] = createSignal(props.text ?? "");
  const [befriend, setBefriend] = createSignal(false);
  const [preview, setPreview] = createSignal<Awaited<ReturnType<JoinInviteSource["inspect"]>>>();
  const [busy, setBusy] = createSignal(false);
  const [joining, setJoining] = createSignal(false);
  const [error, setError] = createSignal(false);
  const [done, setDone] = createSignal<"joined" | "waiting">();
  const [grantedRole, setGrantedRole] = createSignal<string>();
  const [warnings, setWarnings] = createSignal<{ storageCleanupFailed?: boolean; friendRequestFailed?: boolean }>({});
  const [scanning, setScanning] = createSignal(false);
  const [camera, setCamera] = createSignal(false);
  let generation = 0;
  onMount(() => setCamera(typeof navigator.mediaDevices?.getUserMedia === "function"));
  onCleanup(() => { generation++; });
  const change = (update: () => void) => {
    generation++;
    setBusy(false);
    setPreview(undefined);
    setBefriend(false);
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
    if (!invitation) return;
    const current = ++generation;
    setBusy(true);
    setJoining(true);
    setError(false);
    try {
      const joined = await invitation.join({ befriend: befriend() });
      if (current !== generation) return;
      if (typeof joined === "object" && joined.status !== "joined") {
        setPreview({ ...invitation, status: joined.status });
      } else {
        setGrantedRole(typeof joined === "object" ? joined.role : invitation.role);
        setWarnings(typeof joined === "object" ? joined : {});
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
            const inviter = () => invitation().inviter?.name;
            // only an open invite without a known app mismatch can be used.
            const blocked = () => invitation().otherApp ? invitation().otherAppName
              ? t("invite-join-other-app", { app: invitation().otherAppName! })
              : t("invite-join-other-app-generic")
              : invitation().status && invitation().status !== "open"
                ? inviter()
                  ? t(`invite-join-${invitation().status as "used" | "expired" | "revoked"}`, { name: inviter()! })
                  : t(`invite-join-${invitation().status as "used" | "expired" | "revoked"}-generic`)
                : undefined;
            return <div class="hx-join-invite__preview">
              <p><i>{invitation().role
                ? t("invite-join-preview", { resource: invitation().resource, role: invitation().role! })
                : invitation().resource}</i></p>
              <Show when={invitation().inviter}>{person => <><p>{t("invite-join-preview-from")}</p><PersonRow person={person()} /></>}</Show>
              <Show when={blocked()} fallback={<>
                <Show when={!invitation().friend && invitation().inviter}>{person => <Checkbox label={t("invite-join-befriend", { name: person().name })}
                  checked={befriend()} disabled={busy()} onChange={setBefriend} />}</Show>
                <Button variant="primary" disabled={busy()} onClick={() => { void join(); }}>{t("invite-join-confirm", { resource: invitation().resource })}</Button>
              </>}>{reason => <p role="alert">{reason()}</p>}</Show>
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
        ? t("invite-join-waiting", { resource: preview()?.resource ?? "" })
        : t("invite-join-success", { resource: preview()?.resource ?? "", role: grantedRole() ?? "" })}</p>
      <Show when={warnings().friendRequestFailed}><p role="alert">{t("invite-join-friend-failed")}</p></Show>
      <Show when={warnings().storageCleanupFailed}><p role="alert">{t("invite-join-cleanup-failed")}</p></Show>
      <Button variant="secondary" onClick={() => props.onClose(done(), text())}>{t("invite-join-close")}</Button>
    </Show>
  </Screen>;
}
