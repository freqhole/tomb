import { createContext, createEffect, For, Show, type JSX } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";
import type { RequestsAnswer } from "../../../peer/api.js";
import type { BackupPreview } from "../../../peer/core/backup/restore.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { BackupRecovery } from "../devices/backup-recovery.jsx";
import { joinClasses } from "../join-classes.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { PersonRow, type PersonRowProps } from "../people/person-row.jsx";
import { BackButton } from "../primitives/index.js";
import { Screen } from "../patterns/index.js";
import type { ProfileDraft } from "../profile/profile-editor.jsx";
import { FirstRunPresence } from "./first-run-presence.jsx";
import { FirstRunProfile } from "./first-run-profile.jsx";

type IdentityPreview = { person: PersonRowProps["person"] };

export type FirstRunModel =
  | { step: "welcome" | "choice" | "checking" | "creating" | "restoring" }
  | { step: "presence"; audience: PresenceAudience; requests?: RequestsAnswer }
  | ({ step: "name"; name: string } & Partial<Omit<ProfileDraft, "name">>)
  | { step: "fresh" | "backup" | "done"; preview?: IdentityPreview }
  /** a backup file and its code; `link` offers linking instead, after the code proved already used. */
  | { step: "restore"; status: Exclude<BackupRecoveryView, { status: "show-code" }>; link?: boolean; searching?: boolean }
  | { step: "review"; backup: BackupPreview }
  | { step: "error"; message: string };

/** what a committed restore brought back; `null` when the account is back but its history was not imported. */
export type RestoredHistory = { messages: number; threads: number; skipped: number } | null;

/** set around the host's view after a committed restore, so the panel lands on settings → devices with the restored lines. */
export const RestoreLanding = createContext<{ history: RestoredHistory }>();

/** the lines shown above the devices list after a restore. */
export function RestoredLines(props: { history: RestoredHistory }) {
  const t = useT();
  return <div role="status">
    <p>{t("first-run-restored-detail")}</p>
    <p>{t("first-run-restored-in-touch")}</p>
    <Show when={props.history} fallback={<p role="alert">{t("first-run-restored-history-failed")}</p>}>
      {history => <>
        <p>{history().messages ? t("backup-imported", { messages: history().messages, threads: history().threads }) : t("backup-no-history")}</p>
        <Show when={history().skipped}>{count => <p>{t("backup-skipped", { count: count() })}</p>}</Show>
      </>}
    </Show>
  </div>;
}

export type FirstRunAction =
  | "start" | "create" | "restore" | "back" | "confirm-presence" | "confirm-name"
  | "continue-to-backup" | "acknowledge-backup" | "confirm-restore" | "retry" | "finish";

export interface FirstRunClasses {
  root?: string;
  heading?: string;
  detail?: string;
  actions?: string;
  action?: string;
  name?: string;
  preview?: string;
  feedback?: string;
}

export interface FirstRunProps {
  model: FirstRunModel;
  onNameChange: (value: string) => void;
  onProfileChange?: (field: Exclude<keyof ProfileDraft, "name">, value: string) => void;
  onAudienceChange?: (audience: PresenceAudience) => void;
  onRequestsChange?: (requests: RequestsAnswer) => void;
  onAction: (action: FirstRunAction) => void;
  onOpenExisting?: () => void;
  onLink?: () => void;
  /** a backup file and its recovery code, for the restore step; restore is offered only when set. */
  onOpenBackup?: (file: Uint8Array, code: string) => void;
  /** looks up a copy only at the hubs named in the recovery code. */
  onLookupBackup?: (code: string) => void;
  /** an invite opened before this device had an identity; setup comes first, then the invite again. */
  invite?: { from: string; to: string };
  backup?: JSX.Element; // needs: peer.sealedBackup
  class?: string;
  classes?: FirstRunClasses;
}

const actions: Record<FirstRunModel["step"], readonly FirstRunAction[]> = {
  welcome: ["start"],
  choice: ["create"],
  presence: [],
  name: [],
  fresh: ["continue-to-backup"],
  backup: ["acknowledge-backup"],
  checking: [],
  creating: [],
  restoring: [],
  restore: [],
  review: ["back", "confirm-restore"],
  error: ["retry", "back"],
  done: ["finish"],
};

export function FirstRun(props: FirstRunProps) {
  const t = useT();
  const date = useDateFormatter();
  let heading: HTMLElement | undefined;
  createEffect(previous => {
    const step = props.model.step;
    if (step !== previous && (step === "name" || step === "presence")) {
      heading?.closest<HTMLElement>("[data-hx-pattern='screen']")
        ?.querySelector<HTMLElement>("[data-screen-body]")
        ?.focus();
    }
    return step;
  }, props.model.step);
  const preview = () => "preview" in props.model ? props.model.preview : undefined;
  const detail = () => t(`first-run-${props.model.step}-detail`);
  const actionClass = () => joinClasses("hx-first-run__action", props.classes?.action);
  const actionGroup = () => joinClasses("hx-actions", props.classes?.actions);

  return (
    <Screen
      class={joinClasses("hx-first-run", props.classes?.root, props.class)}
      title={
        <span ref={element => { heading = element; }} tabIndex={-1} class={props.classes?.heading}>
          {t(`first-run-${props.model.step}-title`)}
        </span>
      }
    >
      <div class="hx-flow">
        {(props.model.step === "backup" && props.backup) || (
          <>
            <Show
              when={props.model.step === "restoring" || props.model.step === "checking" || props.model.step === "creating"}
              fallback={<Show when={props.model.step !== "name"}><p class={joinClasses("hx-first-run__detail", props.classes?.detail)}>{detail()}</p></Show>}
            >
              <p role="status" class={joinClasses("hx-first-run__detail", props.classes?.detail, props.classes?.feedback)}>{detail()}</p>
            </Show>
            <Show when={(props.model.step === "welcome" || props.model.step === "choice") && props.invite}>
              {invite => <p role="note" class={joinClasses("hx-first-run__detail", props.classes?.detail)}>{t("first-run-invite-pending", { name: invite().from, resource: invite().to })}</p>}
            </Show>
            <Show when={props.model.step === "error" && props.model}>
              {model => <p role="alert" class={props.classes?.feedback}>{model().message}</p>}
            </Show>
            <Show when={preview()}>
              {identity => (
                <div class={joinClasses("hx-first-run__preview", props.classes?.preview)}>
                  <PersonRow person={identity().person} />
                </div>
              )}
            </Show>
            <Show when={props.model.step === "restore" && props.model}>
              {model => <>
                <BackupRecovery model={model().status} onOpen={(file, code) => props.onOpenBackup?.(file, code)}
                  onLookup={props.onLookupBackup} busyLabel={model().searching ? t("first-run-looking-for-backup") : undefined}
                  fileOptional={!!props.onLookupBackup} onAction={() => props.onAction("back")} />
                <Show when={model().link && props.onLink}>
                  <div class={actionGroup()}>
                    <button class={actionClass()} type="button" onClick={() => props.onLink?.()}>{t("first-run-link-existing")}</button>
                  </div>
                </Show>
              </>}
            </Show>
            <Show when={props.model.step === "review" && props.model}>
              {model => {
                const backup = () => model().backup;
                return <>
                  <p>{t("first-run-review-saved", { name: backup().name, when: date(backup().createdAt, "day") })}</p>
                  <p>{t("first-run-review-counts", {
                    friends: backup().friends, apps: backup().apps, groups: backup().groups, threads: backup().threads, messages: backup().messages,
                  })}</p>
                  <Show when={!backup().messages}><p>{t("backup-no-history")}</p></Show>
                  <Show when={backup().used}><p class="hx-flow-notice">{t("first-run-review-used")}</p></Show>
                  <p class="hx-flow-notice"><strong>{t("first-run-review-one-device")}</strong></p>
                </>;
              }}
            </Show>
            <Show when={props.model.step === "choice" && props.onLink}>
              <p class={joinClasses("hx-first-run__detail", props.classes?.detail)}>{t("first-run-link-first")}</p>
            </Show>
            <Show when={props.model.step === "presence" && props.model}>
              {model => (
                <FirstRunPresence
                  audience={model().audience}
                  requests={model().requests}
                  onSelect={audience => props.onAudienceChange?.(audience)}
                  onRequestsChange={requests => props.onRequestsChange?.(requests)}
                  onNext={() => props.onAction("confirm-presence")}
                  onBack={() => props.onAction("back")}
                  classes={props.classes}
                />
              )}
            </Show>
            <Show when={props.model.step === "name" && props.model}>
              {model => (
                <FirstRunProfile
                  model={model()}
                  onChange={(field, value) => field === "name" ? props.onNameChange(value) : props.onProfileChange?.(field, value)}
                  onNext={() => props.onAction("confirm-name")}
                  onBack={() => props.onAction("back")}
                  classes={props.classes}
                />
              )}
            </Show>
            <Show when={actions[props.model.step].length}>
              <div class={actionGroup()}>
                <Show when={actions[props.model.step].includes("back")}>
                  <BackButton class={props.classes?.action} label={t("first-run-action-back")} onClick={() => props.onAction("back")} />
                </Show>
                <Show when={props.model.step === "error" && props.onOpenExisting}>
                  <button class={actionClass()} type="button" onClick={() => props.onOpenExisting?.()}>
                    {t("first-run-action-open-existing")}
                  </button>
                </Show>
                <Show when={props.model.step === "choice" && props.onLink}>
                  <button class={actionClass()} type="button" onClick={() => props.onLink?.()}>{t("first-run-link-existing")}</button>
                </Show>
                <Show when={props.model.step === "choice" && props.onOpenBackup}>
                  <button class={actionClass()} type="button" onClick={() => props.onAction("restore")}>{t("first-run-action-restore")}</button>
                </Show>
                <For each={actions[props.model.step].filter(action => action !== "back")}>
                  {action => (
                    <button class={actionClass()} data-primary type="button" onClick={() => props.onAction(action)}>
                      {t(`first-run-action-${action}`)}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </>
        )}
      </div>
    </Screen>
  );
}
