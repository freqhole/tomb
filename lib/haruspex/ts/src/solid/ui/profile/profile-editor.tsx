import { createUniqueId, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export interface ProfileDraft {
  name: string;
  bio: string;
  avatar: string;
  accent: string;
}

export interface ProfileAccentOption {
  value: string;
  label: string;
}

export interface ProfileEditorClasses {
  root?: string;
  heading?: string;
  fields?: string;
  field?: string;
  control?: string;
  preview?: string;
  feedback?: string;
  submit?: string;
}

export interface ProfileEditorProps {
  draft: ProfileDraft;
  hideHeading?: boolean;
  nameRequired?: boolean;
  /** shown as the name field's tooltip. */
  nameHint?: string;
  /** shown before the fields, for example a live preview of the draft. */
  presentation?: JSX.Element;
  submitLabel?: string;
  cancelLabel?: string;
  /** options for the default accent select; unused when accentPicker is given. */
  accentOptions?: readonly ProfileAccentOption[];
  /** replaces the accent select, for example with an AccentSwatchRow. */
  accentPicker?: JSX.Element;
  avatarPreview?: JSX.Element;
  /** replaces the avatar reference field and its preview, for example with an AvatarPicker. */
  avatarPicker?: JSX.Element;
  status?: "editing" | "saving" | "saved";
  nameError?: string;
  errors?: Partial<Record<keyof ProfileDraft, string>>;
  formError?: string;
  saveDisabled?: boolean;
  onFieldChange: (field: keyof ProfileDraft, value: string) => void;
  onSave: () => void;
  onCancel?: () => void;
  class?: string;
  classes?: ProfileEditorClasses;
}

export function ProfileEditor(props: ProfileEditorProps) {
  const t = useT();
  const id = createUniqueId();
  const fieldError = (field: keyof ProfileDraft) => props.errors?.[field] ?? (field === "name" ? props.nameError : undefined);
  const errorId = (field: keyof ProfileDraft) => `${id}-${field}-error`;
  const disabled = () => props.status === "saving" || props.saveDisabled || Boolean(fieldError("name"));
  const controlClass = () => joinClasses("hx-profile-editor__control", props.classes?.control);

  return (
    <section class={joinClasses("hx-profile-editor", props.classes?.root, props.class)} aria-labelledby={props.hideHeading ? undefined : `${id}-heading`}>
      <Show when={!props.hideHeading}><h2 id={`${id}-heading`} class={props.classes?.heading}>{t("profile-editor-title")}</h2></Show>
      <form onSubmit={event => {
        event.preventDefault();
        if (!disabled()) props.onSave();
      }}>
        <fieldset disabled={props.status === "saving"} class={props.classes?.fields}>
          <Show when={props.presentation}>
            <div data-profile-field="presentation">{props.presentation}</div>
          </Show>
          <div class="hx-profile-editor__field" data-profile-field="name">
            <label class={props.classes?.field}>
              <span>
                {t("profile-name")}
                <Show when={props.nameRequired}>
                  {" "}<span class="hx-profile-editor__required" aria-hidden="true">* {t("field-required")}</span>
                </Show>
              </span>
              <input
                class={controlClass()}
                value={props.draft.name}
                required={props.nameRequired}
                title={props.nameHint}
                onInput={event => props.onFieldChange("name", event.currentTarget.value)}
                aria-invalid={fieldError("name") ? "true" : undefined}
                aria-describedby={fieldError("name") ? errorId("name") : undefined}
              />
            </label>
            <Show when={fieldError("name")}>
              {message => <p role="alert" id={errorId("name")} class={props.classes?.feedback}>{message()}</p>}
            </Show>
          </div>
          <div class="hx-profile-editor__field" data-profile-field="bio">
            <label class={props.classes?.field}>
              {t("profile-bio")}
              <textarea
                class={controlClass()}
                rows={3}
                value={props.draft.bio}
                onInput={event => props.onFieldChange("bio", event.currentTarget.value)}
                aria-invalid={fieldError("bio") ? "true" : undefined}
                aria-describedby={fieldError("bio") ? errorId("bio") : undefined}
              />
            </label>
            <Show when={fieldError("bio")}>
              {message => <p role="alert" id={errorId("bio")} class={props.classes?.feedback}>{message()}</p>}
            </Show>
          </div>
          <Show
            when={props.avatarPicker}
            fallback={
              <>
                <label class={props.classes?.field}>
                  {t("profile-avatar-reference")}
                  <input class={controlClass()} value={props.draft.avatar} onInput={event => props.onFieldChange("avatar", event.currentTarget.value)} />
                </label>
                <Show when={props.avatarPreview}>
                  <div class={props.classes?.preview}>{props.avatarPreview}</div>
                </Show>
              </>
            }
          >
            <div class={props.classes?.preview} data-profile-field="avatar">{props.avatarPicker}</div>
          </Show>
          <Show
            when={props.accentPicker}
            fallback={
              <label class={props.classes?.field}>
                {t("profile-accent")}
                <select
                  class={controlClass()}
                  value={props.draft.accent}
                  aria-invalid={fieldError("accent") ? "true" : undefined}
                  aria-describedby={fieldError("accent") ? errorId("accent") : undefined}
                  onChange={event => props.onFieldChange("accent", event.currentTarget.value)}
                >
                  <option value="">{t("profile-no-accent")}</option>
                  <For each={props.accentOptions}>{option => <option value={option.value}>{option.label}</option>}</For>
                </select>
                <Show when={fieldError("accent")}>
                  {message => <p role="alert" id={errorId("accent")} class={props.classes?.feedback}>{message()}</p>}
                </Show>
              </label>
            }
          >
            <div class={props.classes?.field} data-profile-field="accent">{props.accentPicker}</div>
          </Show>
        </fieldset>
        <Show when={props.formError}><p role="alert" class={props.classes?.feedback}>{props.formError}</p></Show>
        <div class="hx-actions hx-profile-editor__actions">
          <Show when={props.onCancel}>
            <button type="button" class="hx-button hx-button--secondary" disabled={props.status === "saving"} onClick={() => props.onCancel?.()}>
              {props.cancelLabel ?? t("profile-cancel")}
            </button>
          </Show>
          <button class={joinClasses("hx-button", "hx-button--primary", "hx-profile-editor__submit", props.classes?.submit)} type="submit" disabled={disabled()}>
            {props.submitLabel ?? t("profile-save")}
          </button>
        </div>
      </form>
      <p role="status" class={props.classes?.feedback} data-state={props.status}>
        {props.status === "saving" || props.status === "saved" ? t(`profile-${props.status}`) : ""}
      </p>
    </section>
  );
}
