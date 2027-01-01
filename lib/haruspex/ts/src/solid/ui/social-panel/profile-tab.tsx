import { createEffect, createSignal, createUniqueId, on, Show } from "solid-js";
import { logger } from "../../../log.js";
import type { PeerResult, PeerSnapshot, ProfilePatch, ProfileUpdateError } from "../../../peer/api.js";
import type { MessageKey } from "../../../i18n/generated.js";
import { accentFromHex, accentToHex } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { AccentPicker } from "../profile/accent-picker.jsx";
import { AvatarPicker, readDataUrl } from "../profile/avatar-picker.jsx";
import { ProfileEditor, type ProfileDraft } from "../profile/profile-editor.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { HxPersonAbout } from "../presentation/presentation-card.jsx";
import { Button, TextField } from "../primitives/index.js";
import { PeerKeyDisplay, ShareProfile } from "../shared/peer-key-display.jsx";

const log = logger("solid.profile");

const errorMessages: Record<ProfileUpdateError, { key: MessageKey; field?: keyof ProfileDraft }> = {
  display_name_too_long: { key: "profile-error-display-name-too-long", field: "name" },
  display_name_forbidden_character: { key: "profile-error-display-name-forbidden-character", field: "name" },
  bio_too_long: { key: "profile-error-bio-too-long", field: "bio" },
  bio_too_many_lines: { key: "profile-error-bio-too-many-lines", field: "bio" },
  bio_forbidden_character: { key: "profile-error-bio-forbidden-character", field: "bio" },
  status_too_long: { key: "profile-error-status-too-long" },
  status_forbidden_character: { key: "profile-error-status-forbidden-character" },
  status_emoji_invalid: { key: "profile-error-status-emoji-invalid" },
  status_clear_at_invalid: { key: "profile-error-status-clear-at-invalid" },
  status_invalid: { key: "profile-error-status-invalid" },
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

export function ProfileTab(props: {
  person: PeerSnapshot["self"];
  canEdit: boolean;
  busy: boolean;
  save: (patch: ProfilePatch) => Promise<PeerResult>;
  showUnavailable?: boolean;
  shareUrls?: readonly string[];
  /** opens the status editor each time it changes to a nonzero value. */
  statusRequest?: () => number;
}) {
  const t = useT();
  const [editing, setEditing] = createSignal(false);
  const [statusOpen, setStatusOpen] = createSignal(false);
  const [sharing, setSharing] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [edits, setEdits] = createSignal<ProfileDraft>();
  const [base, setBase] = createSignal<ProfileDraft>();
  const [errors, setErrors] = createSignal<Partial<Record<keyof ProfileDraft, string>>>({});
  const [formError, setFormError] = createSignal<string>();
  const [optimistic, setOptimistic] = createSignal<ProfilePatch>();
  let root: HTMLElement | undefined;
  let editButton: HTMLButtonElement | undefined;
  let statusButton: HTMLButtonElement | undefined;
  createEffect(on(() => props.statusRequest?.() ?? 0, request => {
    if (request && props.canEdit) {
      setEditing(false);
      setStatusOpen(true);
    }
  }));
  let wasEditing = false;
  const person = () => optimistic() ? savedProfile(props.person, optimistic()!) : props.person;
  const draft = () => edits() ?? draftFrom(person());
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
    setStatusOpen(false);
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
        log.warn("save-invalid", "profile update invalid");
        const error = errorMessages[result.error];
        const message = t(error.key);
        if (error.field) setErrors({ [error.field]: message });
        else setFormError(message);
      } else {
        log.warn("save-refused", "profile update refused");
        setFormError(t("profile-error-save-failed"));
      }
    } catch {
      log.error("save-caught", "profile update failed");
      setFormError(t("profile-error-save-failed"));
    } finally {
      setSaving(false);
    }
  };
  const pickAvatar = async (file: File, resized?: Blob) => {
    try {
      change("avatar", await readDataUrl(resized ?? file));
    } catch {
      log.warn("avatar-caught", "profile avatar failed");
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
            <div class="hx-profile-tab__header-actions">
              <Show when={!statusOpen()}>
                <Button ref={button => { statusButton = button; }} variant="secondary" onClick={() => setStatusOpen(true)}>
                  {t("profile-status-edit")}
                </Button>
              </Show>
              <button
                ref={element => { editButton = element; }}
                type="button"
                class="hx-button hx-button--secondary"
                onClick={enterEdit}
              >
                {t("profile-edit")}
              </button>
            </div>
          </Show>
        </Show>
      </header>
      <Show when={editing()} fallback={
        <div class="hx-profile-tab__view">
          <HxPresentationCard card={person()} summary={false} />
          <HxPersonAbout person={person()} />
          <Show when={props.canEdit && statusOpen()}>
            <StatusEditor status={props.person.status} save={props.save} busy={props.busy} close={() => {
              setStatusOpen(false);
              queueMicrotask(() => statusButton?.focus());
            }} />
          </Show>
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
          accentPicker={<AccentPicker value={draft().accent} error={errors().accent} onChange={value => change("accent", value)} />}
          avatarPicker={
            <AvatarPicker
              name={person().name}
              initials={person().initials}
              tone={person().tone}
              accent={draft().accent}
              state={draft().avatar.startsWith("data:image/") ? "preview" : "empty"}
              value={draft().avatar.startsWith("data:image/") ? draft().avatar : undefined}
              error={errors().avatar}
              canClear={draft().avatar !== ""}
              maxBytes={1_474_560}
              onPick={(file, resized) => { void pickAvatar(file, resized); }}
              onClear={() => change("avatar", "")}
            />
          }
        />
      </Show>
      <Show when={!editing()}>
        <Show when={sharing()} fallback={<PeerKeyDisplay value={props.person.id} kind="profile" />}>
          <ShareProfile id={props.person.id} shareUrls={props.shareUrls} />
        </Show>
        <Button variant="secondary" aria-expanded={sharing()} onClick={() => setSharing(!sharing())}>{t("friends-share-profile")}</Button>
      </Show>
      <p class="hx-profile-tab__saved" role="status" data-visible={saved() ? "true" : "false"}>
        {saved() ? t("profile-saved") : ""}
      </p>
    </section>
  );
}

const statusDurations = ["hour", "today", "week", "never"] as const;

function StatusEditor(props: {
  status?: PeerSnapshot["self"]["status"];
  save: (patch: ProfilePatch) => Promise<PeerResult>;
  busy: boolean;
  close: () => void;
}) {
  const t = useT();
  const [text, setText] = createSignal(props.status?.text ?? "");
  const [emoji, setEmoji] = createSignal(props.status?.emoji ?? "");
  const [expiry, setExpiry] = createSignal(props.status?.clearAt ? "keep" : "never");
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const busy = () => saving() || props.busy;
  const save = async (clear = false) => {
    if (busy()) return;
    setSaving(true);
    setError(undefined);
    try {
      const now = Date.now();
      const tomorrow = new Date(now);
      tomorrow.setHours(24, 0, 0, 0);
      const clearAt = expiry() === "hour" ? now + 3_600_000
        : expiry() === "today" ? tomorrow.getTime()
        : expiry() === "week" ? now + 604_800_000
        : expiry() === "keep" && (props.status?.clearAt ?? 0) > now ? props.status?.clearAt : undefined;
      const result = await props.save({ status: clear ? null : {
        text: text(), ...(emoji().trim() && { emoji: emoji().trim() }), ...(clearAt && { clearAt }),
      } });
      if (result.ok) props.close();
      else {
        log.warn("status-refused", "profile status refused");
        setError(t(result.reason === "invalid_profile" ? errorMessages[result.error].key : "profile-error-save-failed"));
      }
    } catch {
      log.error("status-caught", "profile status failed");
      setError(t("profile-error-save-failed"));
    } finally {
      setSaving(false);
    }
  };
  const expiryId = createUniqueId();
  return <form class="hx-profile-status" aria-label={t("profile-status-edit")} onSubmit={event => { event.preventDefault(); void save(); }}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy()) props.close();
    }}>
    <TextField ref={input => queueMicrotask(() => input.focus())} label={t("profile-status-text")} value={text()}
      disabled={busy()} onInput={event => setText(event.currentTarget.value)} />
    <TextField label={t("profile-status-emoji")} value={emoji()} disabled={busy()}
      onInput={event => setEmoji(event.currentTarget.value)} />
    <div data-hxp="text-field">
      <label for={expiryId}>{t("profile-status-expiry")}</label>
      <div data-field-control>
        <select id={expiryId} disabled={busy()} value={expiry()} onChange={event => setExpiry(event.currentTarget.value)}>
          <Show when={props.status?.clearAt}><option value="keep">{t("profile-status-keep")}</option></Show>
          {statusDurations.map(value => <option value={value}>{t(`profile-status-${value}`)}</option>)}
        </select>
      </div>
    </div>
    <Show when={error()}><p role="alert">{error()}</p></Show>
    <div class="hx-actions">
      <Button variant="secondary" disabled={busy()} onClick={props.close}>{t("friends-detail-cancel")}</Button>
      <Show when={props.status}><Button variant="secondary" disabled={busy()} onClick={() => { void save(true); }}>
        {t("profile-status-clear")}
      </Button></Show>
      <Button variant="primary" type="submit" disabled={busy() || !(text().trim() || emoji().trim())}>{t("profile-save")}</Button>
    </div>
  </form>;
}
