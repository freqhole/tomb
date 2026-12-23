import { createEffect, createSignal, Show } from "solid-js";
import type { PeerResult, PeerSnapshot, ProfilePatch, ProfileUpdateError } from "../../../peer/api.js";
import type { MessageKey } from "../../../i18n/generated.js";
import { accentFromHex, accentToHex } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { AvatarPicker } from "../profile/avatar-picker.jsx";
import { ProfileEditor, type ProfileDraft } from "../profile/profile-editor.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

const errorMessages: Record<ProfileUpdateError, { key: MessageKey; field?: keyof ProfileDraft }> = {
  display_name_too_long: { key: "profile-error-display-name-too-long", field: "name" },
  display_name_forbidden_character: { key: "profile-error-display-name-forbidden-character", field: "name" },
  bio_too_long: { key: "profile-error-bio-too-long", field: "bio" },
  bio_too_many_lines: { key: "profile-error-bio-too-many-lines", field: "bio" },
  bio_forbidden_character: { key: "profile-error-bio-forbidden-character", field: "bio" },
  avatar_too_large: { key: "profile-error-avatar-too-large", field: "avatar" },
  avatar_invalid: { key: "profile-error-avatar-invalid", field: "avatar" },
  handle_invalid: { key: "profile-error-handle-invalid", field: "name" },
  accent_invalid: { key: "profile-error-accent-invalid", field: "accent" },
  ext_invalid: { key: "profile-error-ext-invalid" },
  ext_too_large: { key: "profile-error-ext-too-large" },
};

function draftFrom(person: PeerSnapshot["self"]): ProfileDraft {
  const picture = person.picture?.startsWith("data:image/") ? person.picture
    : person.avatar ?? "";
  return {
    name: person.name,
    bio: person.bio ?? "",
    avatar: picture,
    accent: typeof person.accent === "number" ? accentToHex(person.accent)
      : typeof person.accent === "string" && /^#[\da-f]{6}$/iu.test(person.accent) ? person.accent : "",
  };
}

function snapshotMatches(person: PeerSnapshot["self"], patch: ProfilePatch): boolean {
  if (patch.name !== undefined && person.name !== patch.name) return false;
  if (patch.bio !== undefined && !(patch.bio === null ? !person.bio : person.bio === patch.bio)) return false;
  if (patch.avatar !== undefined && !(patch.avatar === null
    ? !person.picture && !person.avatar
    : person.picture === patch.avatar || person.avatar === patch.avatar)) return false;
  if (patch.accent !== undefined && !(patch.accent === null ? person.accent == null : person.accent === patch.accent)) return false;
  return true;
}

function savedProfile(person: PeerSnapshot["self"], patch: ProfilePatch): PeerSnapshot["self"] {
  return {
    ...person,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.bio !== undefined ? { bio: patch.bio } : {}),
    ...(patch.avatar !== undefined ? { avatar: patch.avatar ?? undefined, picture: patch.avatar ?? undefined } : {}),
    ...(patch.accent !== undefined ? { accent: patch.accent ?? undefined } : {}),
  };
}

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("could not read avatar"));
    reader.onerror = () => reject(reader.error ?? new Error("could not read avatar"));
    reader.readAsDataURL(file);
  });
}

export function ProfileTab(props: {
  person: PeerSnapshot["self"];
  canEdit: boolean;
  busy: boolean;
  save: (patch: ProfilePatch) => Promise<PeerResult>;
  showUnavailable?: boolean;
}) {
  const t = useT();
  const [editing, setEditing] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [edits, setEdits] = createSignal<ProfileDraft>();
  const [base, setBase] = createSignal<ProfileDraft>();
  const [errors, setErrors] = createSignal<Partial<Record<keyof ProfileDraft, string>>>({});
  const [formError, setFormError] = createSignal<string>();
  const [optimistic, setOptimistic] = createSignal<ProfilePatch>();
  let root: HTMLElement | undefined;
  let editButton: HTMLButtonElement | undefined;
  let wasEditing = false;
  const person = () => optimistic() ? savedProfile(props.person, optimistic()!) : props.person;
  const draft = () => edits() ?? draftFrom(person());
  const accent = () => {
    const value = person().accent;
    return typeof value === "number" ? accentToHex(value) : value ?? undefined;
  };
  const changed = () => {
    const start = base();
    const next = edits();
    return Boolean(start && next && (
      start.name !== next.name || start.bio !== next.bio || start.avatar !== next.avatar || start.accent !== next.accent
    ));
  };

  createEffect(() => {
    const patch = optimistic();
    if (patch && snapshotMatches(props.person, patch)) setOptimistic(undefined);
  });
  createEffect(() => {
    if (editing()) {
      wasEditing = true;
      queueMicrotask(() => root?.querySelector<HTMLInputElement>(
        '.hx-profile-editor input:not([type="color"]):not([type="file"])',
      )?.focus());
    } else if (wasEditing) {
      wasEditing = false;
      queueMicrotask(() => editButton?.focus());
    }
  });

  const enterEdit = () => {
    const initial = draftFrom(person());
    setBase(initial);
    setEdits(initial);
    setErrors({});
    setFormError(undefined);
    setSaved(false);
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setEdits(undefined);
    setErrors({});
    setFormError(undefined);
  };
  const change = (field: keyof ProfileDraft, value: string) => {
    setSaved(false);
    setEdits(current => current ? { ...current, [field]: value } : current);
    setErrors(current => ({ ...current, [field]: undefined }));
    setFormError(undefined);
  };
  const patchFromDraft = (): ProfilePatch => {
    const start = base()!;
    const next = draft();
    return {
      ...(start.name !== next.name ? { name: next.name } : {}),
      ...(start.bio !== next.bio ? { bio: next.bio === "" ? null : next.bio } : {}),
      ...(start.avatar !== next.avatar ? { avatar: next.avatar === "" ? null : next.avatar } : {}),
      ...(start.accent !== next.accent ? { accent: next.accent === "" ? null : accentFromHex(next.accent) } : {}),
    };
  };
  const save = async () => {
    const patch = patchFromDraft();
    if (!Object.keys(patch).length) return;
    setSaving(true);
    setErrors({});
    setFormError(undefined);
    try {
      const result = await props.save(patch);
      if (result.ok) {
        setOptimistic(patch);
        setSaved(true);
        setEditing(false);
        setEdits(undefined);
        return;
      }
      if (result.reason === "invalid_profile") {
        const error = errorMessages[result.error];
        const message = t(error.key);
        if (error.field) setErrors({ [error.field]: message });
        else setFormError(message);
      } else {
        setFormError(t("profile-error-save-failed"));
      }
    } catch {
      setFormError(t("profile-error-save-failed"));
    } finally {
      setSaving(false);
    }
  };
  const pickAvatar = async (file: File, resized?: Blob) => {
    try {
      change("avatar", await readDataUrl(resized ?? file));
    } catch {
      setErrors(current => ({ ...current, avatar: t("profile-error-avatar-invalid") }));
    }
  };

  return (
    <section
      ref={element => { root = element; }}
      class="hx-profile-tab"
      aria-label={t("profile-view-title")}
      onKeyDown={event => {
        if (editing() && event.key === "Escape") {
          if (saving() || props.busy) return;
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    >
      <header class="hx-profile-tab__header">
        <h2>{t("profile-view-title")}</h2>
        <Show when={!editing()}>
          <Show when={props.canEdit} fallback={props.showUnavailable ? (
            <button type="button" class="hx-button hx-button--secondary" disabled>
              {t("panel-not-available", { capability: "peer.setProfile" })}
            </button>
          ) : null}>
            <button
              ref={element => { editButton = element; }}
              type="button"
              class="hx-button hx-button--secondary"
              onClick={enterEdit}
            >
              {t("profile-edit")}
            </button>
          </Show>
        </Show>
      </header>
      <Show when={editing()} fallback={
        <div class="hx-profile-tab__view">
          <HxPresentationCard card={person()}>
            <Show when={person().accent !== undefined && person().accent !== null}>
              <span class="hx-profile-tab__accent" style={{ "--hx-profile-accent": accent() }}>
                {t("profile-view-accent", { accent: String(accent()) })}
              </span>
            </Show>
          </HxPresentationCard>
        </div>
      }>
        <ProfileEditor
          draft={draft()}
          status={props.busy || saving() ? "saving" : "editing"}
          errors={errors()}
          formError={formError()}
          saveDisabled={!changed()}
          onFieldChange={change}
          onSave={() => { void save(); }}
          onCancel={cancel}
          classes={{ root: "hx-profile-tab__editor" }}
          accentPicker={
            <label>
              {t("profile-accent")}
              <span class="hx-profile-tab__accent-control">
                <input
                  type="color"
                  value={draft().accent}
                  aria-invalid={errors().accent ? "true" : undefined}
                  aria-describedby={errors().accent ? "profile-accent-error" : undefined}
                  onInput={event => change("accent", event.currentTarget.value)}
                />
                <button type="button" class="hx-button hx-button--secondary" onClick={() => change("accent", "")}>
                  {t("profile-no-accent")}
                </button>
              </span>
              <Show when={errors().accent}>
                {message => <span id="profile-accent-error" role="alert">{message()}</span>}
              </Show>
            </label>
          }
          avatarPicker={
            <AvatarPicker
              name={person().name}
              initials={person().initials}
              tone={person().tone}
              state={draft().avatar.startsWith("data:image/") ? "preview" : "empty"}
              value={draft().avatar.startsWith("data:image/") ? draft().avatar : undefined}
              error={errors().avatar}
              showSave={false}
              canClear={Boolean(person().avatar || person().picture || draft().avatar)}
              maxBytes={1_474_560}
              onPick={(file, resized) => { void pickAvatar(file, resized); }}
              onSave={() => {}}
              onClear={() => change("avatar", "")}
            />
          }
        />
      </Show>
      <PeerKeyDisplay value={props.person.id} />
      <p class="hx-profile-tab__saved" role="status" data-visible={saved() ? "true" : "false"}>
        {saved() ? t("profile-saved") : ""}
      </p>
    </section>
  );
}
