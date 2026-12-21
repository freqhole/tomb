import { createUniqueId, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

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

export type ProfileEditorTranslate = (key:
  | "title" | "name" | "bio" | "avatar" | "accent" | "no-accent"
  | "save" | "saving" | "saved",
) => string;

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
  /** options for the default accent select; unused when accentPicker is given. */
  accentOptions?: readonly ProfileAccentOption[];
  /** replaces the accent select, for example with an AccentSwatchRow. */
  accentPicker?: JSX.Element;
  avatarPreview?: JSX.Element;
  /** replaces the avatar reference field and its preview, for example with an AvatarPicker. */
  avatarPicker?: JSX.Element;
  status?: "editing" | "saving" | "saved";
  nameError?: string;
  saveDisabled?: boolean;
  translate: ProfileEditorTranslate;
  onFieldChange: (field: keyof ProfileDraft, value: string) => void;
  onSave: () => void;
  class?: string;
  classes?: ProfileEditorClasses;
}

export function ProfileEditor(props: ProfileEditorProps) {
  const id = createUniqueId();
  const disabled = () => props.status === "saving" || props.saveDisabled || Boolean(props.nameError);
  const controlClass = () => joinClasses("hx-profile-editor__control", props.classes?.control);

  return (
    <section class={joinClasses("hx-profile-editor", props.classes?.root, props.class)} aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} class={props.classes?.heading}>{props.translate("title")}</h2>
      <form onSubmit={event => {
        event.preventDefault();
        if (!disabled()) props.onSave();
      }}>
        <fieldset disabled={props.status === "saving"} class={props.classes?.fields}>
          <label class={props.classes?.field}>
            {props.translate("name")}
            <input
              class={controlClass()}
              value={props.draft.name}
              onInput={event => props.onFieldChange("name", event.currentTarget.value)}
              aria-invalid={props.nameError ? "true" : undefined}
              aria-describedby={props.nameError ? `${id}-name-error` : undefined}
            />
          </label>
          <Show when={props.nameError}>
            <p role="alert" id={`${id}-name-error`} class={props.classes?.feedback}>{props.nameError}</p>
          </Show>
          <label class={props.classes?.field}>
            {props.translate("bio")}
            <textarea class={controlClass()} rows={3} value={props.draft.bio} onInput={event => props.onFieldChange("bio", event.currentTarget.value)} />
          </label>
          <Show
            when={props.avatarPicker}
            fallback={
              <>
                <label class={props.classes?.field}>
                  {props.translate("avatar")}
                  <input class={controlClass()} value={props.draft.avatar} onInput={event => props.onFieldChange("avatar", event.currentTarget.value)} />
                </label>
                <Show when={props.avatarPreview}>
                  <div class={props.classes?.preview}>{props.avatarPreview}</div>
                </Show>
              </>
            }
          >
            <div class={props.classes?.preview}>{props.avatarPicker}</div>
          </Show>
          <Show
            when={props.accentPicker}
            fallback={
              <label class={props.classes?.field}>
                {props.translate("accent")}
                <select class={controlClass()} value={props.draft.accent} onChange={event => props.onFieldChange("accent", event.currentTarget.value)}>
                  <option value="">{props.translate("no-accent")}</option>
                  <For each={props.accentOptions}>{option => <option value={option.value}>{option.label}</option>}</For>
                </select>
              </label>
            }
          >
            <div class={props.classes?.field}>{props.accentPicker}</div>
          </Show>
        </fieldset>
        <button class={joinClasses("hx-profile-editor__submit", props.classes?.submit)} type="submit" disabled={disabled()}>
          {props.translate("save")}
        </button>
      </form>
      <p role="status" class={props.classes?.feedback}>
        {props.status === "saving" || props.status === "saved" ? props.translate(props.status) : ""}
      </p>
    </section>
  );
}
