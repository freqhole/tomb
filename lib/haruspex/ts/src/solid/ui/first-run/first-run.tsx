import { createEffect, For, Show, type JSX } from "solid-js";
import type { RequestsAnswer } from "../../../peer/api.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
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
  | { step: "error"; message: string };

export type FirstRunAction =
  | "start" | "create" | "restore" | "back" | "confirm-presence" | "confirm-name"
  | "continue-to-backup" | "acknowledge-backup" | "retry" | "finish";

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
  error: ["retry", "back"],
  done: ["finish"],
};

export function FirstRun(props: FirstRunProps) {
  const t = useT();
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
