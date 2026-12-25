import { createSignal, createUniqueId, For, Show, type JSX } from "solid-js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { PersonRow, type PersonRowProps } from "../people/person-row.jsx";
import { BackButton } from "../primitives/index.js";
import { FirstRunPresence } from "./first-run-presence.jsx";

type IdentityPreview = { person: PersonRowProps["person"]; fingerprint?: string };

export type FirstRunModel =
  | { step: "welcome" | "choice" | "checking" | "creating" | "restoring" }
  /** "who can see me online", asked before the profile is created; friends unless the person picks another. */
  | { step: "presence"; audience: PresenceAudience }
  | { step: "name"; name: string; preview?: IdentityPreview }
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
  onAudienceChange?: (audience: PresenceAudience) => void;
  onAction: (action: FirstRunAction) => void;
  onOpenExisting?: () => void;
  onLink?: () => void;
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
  const headingId = createUniqueId();
  const [nameTouched, setNameTouched] = createSignal(false);
  const name = () => props.model.step === "name" && props.model;
  const validName = () => {
    const model = name();
    return model && model.name.trim().length > 0;
  };
  const preview = () => "preview" in props.model ? props.model.preview : undefined;
  const detail = () => t(`first-run-${props.model.step}-detail`);
  const actionClass = () => joinClasses("hx-first-run__action", props.classes?.action);
  const actionGroup = () => joinClasses("hx-first-run__actions", props.classes?.actions);

  return <>{(props.model.step === "backup" && props.backup) || (
    <section class={joinClasses("hx-first-run", props.classes?.root, props.class)} aria-labelledby={headingId}>
      <h2 id={headingId} class={props.classes?.heading}>{t(`first-run-${props.model.step}-title`)}</h2>
      <Show
        when={props.model.step === "restoring" || props.model.step === "checking" || props.model.step === "creating"}
        fallback={<p class={joinClasses("hx-first-run__detail", props.classes?.detail)}>{detail()}</p>}
      >
        <p role="status" class={joinClasses("hx-first-run__detail", props.classes?.detail, props.classes?.feedback)}>{detail()}</p>
      </Show>
      <Show when={props.model.step === "error" && props.model}>
        {model => <p role="alert" class={props.classes?.feedback}>{model().message}</p>}
      </Show>
      <Show when={preview()}>
        {identity => (
          <div class={joinClasses("hx-first-run__preview", props.classes?.preview)}>
            <PersonRow person={identity().person} />
            <Show when={identity().fingerprint}>
              <p>{t("first-run-label-fingerprint")} <code>{identity().fingerprint}</code></p>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.model.step === "presence" && props.model}>
        {model => (
          <FirstRunPresence
            audience={model().audience}
            onSelect={audience => props.onAudienceChange?.(audience)}
            onNext={() => props.onAction("confirm-presence")}
            onBack={() => props.onAction("back")}
            classes={props.classes}
          />
        )}
      </Show>
      <Show when={name()}>
        {model => (
          <form onSubmit={event => {
            event.preventDefault();
            if (validName()) props.onAction("confirm-name");
          }}>
            <label class={props.classes?.name}>
              {t("first-run-label-name")}
              <input value={model().name} onInput={event => {
                setNameTouched(true);
                props.onNameChange(event.currentTarget.value);
              }} />
            </label>
            <Show when={nameTouched() && !validName()}>
              <p role="alert" class={props.classes?.feedback}>{t("first-run-error-invalid-name")}</p>
            </Show>
            <div class={actionGroup()}>
              <button class={actionClass()} data-primary type="submit" disabled={!validName()}>{t("first-run-action-confirm-name")}</button>
              <BackButton class={props.classes?.action} label={t("first-run-action-back")} onClick={() => props.onAction("back")} />
            </div>
          </form>
        )}
      </Show>
      <Show when={actions[props.model.step].length}>
        <div class={actionGroup()}>
          <For each={actions[props.model.step]}>
            {(action, index) => action === "back"
              ? <BackButton class={props.classes?.action} label={t("first-run-action-back")} onClick={() => props.onAction(action)} />
              : (
              <button class={actionClass()} data-primary={index() === 0 ? "" : undefined} type="button" onClick={() => props.onAction(action)}>
                {t(`first-run-action-${action}`)}
              </button>
            )}
          </For>
          <Show when={props.model.step === "error" && props.onOpenExisting}>
            <button class={actionClass()} type="button" onClick={() => props.onOpenExisting?.()}>
              {t("first-run-action-open-existing")}
            </button>
          </Show>
          <Show when={props.model.step === "choice" && props.onLink}>
            <button class={actionClass()} type="button" onClick={() => props.onLink?.()}>{t("first-run-link-existing")}</button>
          </Show>
        </div>
      </Show>
    </section>
  )}</>;
}
