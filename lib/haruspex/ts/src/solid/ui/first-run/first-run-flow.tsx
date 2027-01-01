import { createEffect, createMemo, onCleanup, onMount, Show, createSignal, type JSX } from "solid-js";
import type { Bootstrap, BootstrapError, BootstrapState } from "../../../peer/bootstrap/bootstrap.js";
import type { RemoteBootstrap } from "../../../peer/bootstrap/remote.js";
import type { BackupPreview, RestoreRefusal } from "../../../peer/core/backup/restore.js";
import type { Peer, PresenceAudience, RequestsAnswer } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { DEFAULT_PRESENCE_AUDIENCE } from "../../../social/profile/presence.js";
import { accentFromHex } from "../../../state/accent-color.js";
import { DeviceLink } from "../devices/device-link.jsx";
import { useT } from "../i18n/context.jsx";
import { Screen } from "../patterns/index.js";
import type { ProfileDraft } from "../profile/profile-editor.jsx";
import { JoinInvite, type JoinInviteSource } from "../requests/join-invite.jsx";
import { createJoinInviteSource, retryWaitingInvites, type JoinInviteSourceOptions } from "../requests/join-invite-source.js";
import { FirstRun, RestoreLanding, type FirstRunAction, type FirstRunModel, type RestoredHistory } from "./first-run.jsx";
import { firstRunModelFromBootstrap } from "./bootstrap-model.js";
import { clearPendingInvite, readPendingInvite } from "./pending-invite.js";

type Kebab<Text extends string> = Text extends `${infer Start}_${infer End}` ? `${Start}-${Kebab<End>}` : Text;
type RefusalKey = Kebab<RestoreRefusal>;

export interface FirstRunFlowProps {
  bootstrap: Bootstrap | RemoteBootstrap;
  children: (peer: Peer | RemotePeer) => JSX.Element;
  /** optional authority-backed inspection and redemption, optionally constructed from the ready peer. */
  inviteSource?: JoinInviteSource | ((peer: Peer | RemotePeer) => JoinInviteSource | undefined);
  /** the host's own resource, for the peer-backed invite source. */
  inviteResource?: JoinInviteSourceOptions;
}

export function FirstRunFlow(props: FirstRunFlowProps) {
  const t = useT();
  const [pendingInvite, setPendingInvite] = createSignal(readPendingInvite());
  const [inviteCleanupError, setInviteCleanupError] = createSignal(false);
  const [state, setState] = createSignal<BootstrapState | { readonly phase: "ready"; readonly peer: RemotePeer }>(props.bootstrap.state());
  const [step, setStep] = createSignal<"welcome" | "choice" | "presence" | "name" | "restore" | "review">("choice");
  const [restoreStatus, setRestoreStatus] = createSignal<Extract<FirstRunModel, { step: "restore" }>>({ step: "restore", status: { status: "restore" } });
  const [review, setReview] = createSignal<{ backup: BackupPreview; bytes: Uint8Array; code: string }>();
  // "pending" while a restore runs; afterwards the panel lands on settings → devices with what came back.
  const [restored, setRestored] = createSignal<RestoredHistory | "pending">();
  const landing = () => {
    const after = restored();
    return after === undefined || after === "pending" ? undefined : { history: after };
  };
  const [privacy, setPrivacy] = createSignal<{ audience: PresenceAudience; requests: RequestsAnswer }>({
    audience: DEFAULT_PRESENCE_AUDIENCE, requests: "allowed",
  });
  const [profile, setProfile] = createSignal<ProfileDraft>({ name: "", bio: "", avatar: "", accent: "" });
  const changeProfile = (field: keyof ProfileDraft, value: string) => setProfile(draft => ({ ...draft, [field]: value }));
  const [localError, setLocalError] = createSignal<BootstrapError>();
  let linkAttempt = 0;
  const errorMessage = (error: BootstrapError) => {
    if (error.reason === "invalid_profile") return t(`first-run-error-invalid-${error.field}`);
    if (error.reason === "identity_exists") return t("first-run-error-identity-exists");
    if (error.reason === "link_unavailable") return t("first-run-error-link-unavailable");
    if (error.reason === "restore_refused") return t(`first-run-refused-${error.refusal.replaceAll("_", "-") as RefusalKey}`);
    return t(`first-run-error-${error.reason}`);
  };
  const unsubscribe = props.bootstrap.subscribe(next => setState(next));
  onCleanup(() => {
    linkAttempt++;
    unsubscribe();
    void props.bootstrap.cancel();
  });
  onMount(() => {
    const onHashChange = () => {
      const invite = readPendingInvite(false);
      if (invite) setPendingInvite(invite);
    };
    window.addEventListener("hashchange", onHashChange);
    onCleanup(() => window.removeEventListener("hashchange", onHashChange));
    void props.bootstrap.open();
  });

  const model = (): FirstRunModel | undefined => {
    const current = state();
    const error = localError();
    if (restored() === "pending" && (current.phase === "ready" || current.phase === "creating")) return { step: "restoring" };
    if (current.phase === "empty" && error) {
      return { step: "error", message: errorMessage(error) };
    }
    if (current.phase === "empty") {
      if (step() === "presence") return { step: "presence", ...privacy() };
      if (step() === "name") return { step: "name", ...profile() };
      if (step() === "restore") return restoreStatus();
      const opened = review();
      if (step() === "review" && opened) return { step: "review", backup: opened.backup };
      return { step: step() === "welcome" ? "welcome" : "choice" };
    }
    return firstRunModelFromBootstrap(current, errorMessage);
  };
  const currentError = () => {
    const current = state();
    return current.phase === "failed" ? current.error : localError();
  };
  const readyPeer = () => {
    const current = state();
    return current.phase === "ready" ? current.peer : undefined;
  };
  const inviteSource = createMemo(() => {
    const peer = readyPeer();
    return peer && ((typeof props.inviteSource === "function" ? props.inviteSource(peer) : props.inviteSource)
      ?? createJoinInviteSource(peer, props.inviteResource));
  });
  createEffect(() => {
    const peer = readyPeer();
    const source = inviteSource();
    if (!peer || !source || pendingInvite()) return;
    let active = true;
    let online = false;
    let checking = false;
    let changed = false;
    const check = async () => {
      if (checking) { changed = true; return; }
      checking = true;
      try {
        const next = (await peer.snapshot()).connection === "online";
        const retry = active && next && !online;
        online = next;
        if (retry) await retryWaitingInvites(source, () => active, props.inviteResource?.storage);
      } catch { /* a later peer change can retry */ }
      finally {
        checking = false;
        if (active && changed) { changed = false; void check(); }
      }
    };
    const stop = peer.subscribe(() => { void check(); });
    onCleanup(() => { active = false; stop(); });
    void check();
  });
  const linkOffer = () => {
    const current = state();
    return current.phase === "linking" ? current.offer : undefined;
  };
  const openExisting = async () => {
    setLocalError(undefined);
    const result = await props.bootstrap.open();
    if (!result.ok) setLocalError(result);
  };
  const create = async () => {
    setLocalError(undefined);
    const { name, bio, avatar, accent } = profile();
    const { audience: presenceAudience, requests } = privacy();
    const color = accentFromHex(accent);
    const input = {
      name,
      ...(bio && { bio }),
      ...(avatar && { avatar }),
      ...(color !== undefined && { accent: color }),
      settings: { presenceAudience, requests },
    };
    const result = await props.bootstrap.createIdentity(input);
    if (!result.ok) setLocalError(result);
  };
  const connect = async () => {
    const attempt = ++linkAttempt;
    setLocalError(undefined);
    const { name, bio, avatar, accent } = profile();
    const color = accentFromHex(accent);
    const result = await props.bootstrap.connectExisting({
      ...(name && { name }),
      ...(bio && { bio }),
      ...(avatar && { avatar }),
      ...(color !== undefined && { accent: color }),
    });
    if (attempt === linkAttempt && !result.ok) setLocalError(result);
  };
  const cancelLink = () => {
    linkAttempt++;
    setStep("choice");
    void props.bootstrap.cancel();
  };
  const restoreFailed = (error: BootstrapError) => {
    const message = error.reason === "identity_exists" ? t("first-run-restore-exists") : errorMessage(error);
    setStep("restore");
    setRestoreStatus({
      step: "restore", status: { status: "restore-failed", detail: message },
      ...(error.reason === "restore_refused" && error.refusal === "already_used" && { link: true }),
    });
  };
  const openBackup = async (bytes: Uint8Array, code: string) => {
    setRestoreStatus({ step: "restore", status: { status: "restoring" } });
    const result = await props.bootstrap.previewRestore(bytes, code);
    if (!result.ok) return restoreFailed(result);
    setReview({ backup: result.value, bytes, code });
    setRestoreStatus({ step: "restore", status: { status: "restore" } });
    setStep("review");
  };
  const lookupBackup = async (code: string) => {
    setRestoreStatus({ step: "restore", status: { status: "restoring" }, searching: true });
    const result = await props.bootstrap.findBackupCopy(code);
    if (!result.ok) {
      const detail = result.reason === "recovery_code_invalid" ? t("backup-recovery-code-invalid")
        : result.reason === "bundle_invalid" ? t("backup-bundle-invalid") : t("backup-copy-lookup-failed");
      setRestoreStatus({ step: "restore", status: { status: "restore-failed", detail } });
      return;
    }
    await openBackup(result.value.bytes, code);
  };
  const restore = async () => {
    const opened = review();
    if (!opened) return;
    setRestored("pending");
    const result = await props.bootstrap.restoreFile(opened.bytes, opened.code);
    setReview(undefined);
    if (result.ok) {
      const { messages, threads, skipped } = result.value;
      setRestored({ messages, threads, skipped: skipped.length });
    } else if (props.bootstrap.state().phase === "ready") {
      setRestored(null);
    } else {
      setRestored(undefined);
      restoreFailed(result);
    }
  };
  const action = (selected: FirstRunAction) => {
    setLocalError(undefined);
    switch (selected) {
      case "start": setStep("choice"); break;
      case "create": setStep("name"); break;
      case "confirm-name": setStep("presence"); break;
      case "confirm-presence": void create(); break;
      case "restore":
        setRestoreStatus({ step: "restore", status: { status: "restore" } });
        setStep("restore");
        break;
      case "confirm-restore": void restore(); break;
      case "back":
        setReview(undefined);
        setStep(step() === "presence" ? "name" : step() === "choice" ? "welcome" : step() === "review" ? "restore" : "choice");
        if (state().phase === "failed") void openExisting();
        break;
      case "retry": void openExisting(); break;
    }
  };

  return <>
    <Show when={inviteCleanupError()}><p role="alert">{t("invite-join-pending-clear-failed")}</p></Show>
    <Show when={restored() !== "pending" && readyPeer()} fallback={
      <div class="hx-first-run-frame" data-step={state().phase === "linking" ? "linking" : model()?.step ?? "checking"}>
        <Show when={state().phase === "linking"} fallback={
          <FirstRun
            model={model() ?? { step: "checking" }}
            onNameChange={name => changeProfile("name", name)}
            onProfileChange={changeProfile}
            onAudienceChange={audience => setPrivacy(current => ({ ...current, audience }))}
            onRequestsChange={requests => setPrivacy(current => ({ ...current, requests }))}
            onAction={action}
            onLink={props.bootstrap.capabilities().connectExisting ? () => { void connect(); } : undefined}
            onOpenBackup={props.bootstrap.capabilities().restore ? (bytes, code) => { void openBackup(bytes, code); } : undefined}
            onLookupBackup={props.bootstrap.capabilities().restore ? code => { void lookupBackup(code); } : undefined}
            onOpenExisting={currentError()?.reason === "identity_exists" ? () => { void openExisting(); } : undefined}
            invite={pendingInvite() && {
              from: pendingInvite()!.payload.inviter?.name ?? t("people-presence-unknown"),
              to: pendingInvite()!.payload.title ?? t("apps-kind"),
            }}
          />
        }>
          <Screen class="hx-first-run" title={t("first-run-choice-title")}>
            <p>{t("first-run-link-profile")}</p>
            <Show when={linkOffer()} fallback={
              <div class="hx-flow">
                <p role="status">{t("first-run-linking-detail")}</p>
                <button type="button" class="hx-button hx-button--secondary" onClick={cancelLink}>{t("devices-link-cancel")}</button>
              </div>
            }>
              {offer => <DeviceLink
                offer={offer()}
                onConfirm={accepted => { void props.bootstrap.confirmLink(accepted); }}
                onCancel={cancelLink}
              />}
            </Show>
          </Screen>
        </Show>
      </div>
    }>
      {peer => <Show keyed when={pendingInvite()} fallback={
        <RestoreLanding.Provider value={landing()}>{props.children(peer())}</RestoreLanding.Provider>
      }>
        {invite => <JoinInvite text={invite.text} source={inviteSource()}
          onClose={(outcome, text) => {
            if (outcome && text === invite.text) setInviteCleanupError(!clearPendingInvite(invite.text) && outcome === "joined");
            setPendingInvite(undefined);
          }} />}
      </Show>}
    </Show>
  </>;
}
