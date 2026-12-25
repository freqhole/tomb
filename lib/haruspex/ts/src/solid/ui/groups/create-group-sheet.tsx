import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { PROFILE_AVATAR_MAX_BYTES, validateAvatar } from "../../../social/profile/values.js";
import { useT } from "../i18n/context.jsx";
import { Sheet } from "../patterns/screen/index.jsx";
import { memberInitial } from "../people/member-avatar-stack.jsx";
import { Stack, TextField } from "../primitives/index.js";
import { AccentPicker } from "../profile/accent-picker.jsx";
import { AvatarPicker, checkAvatarFile, readDataUrl, type AvatarPickerState } from "../profile/avatar-picker.jsx";
import type { CreateGroupDraft } from "./create-group.jsx";

export interface CreateGroupSheetProps {
  onCreate: (draft: CreateGroupDraft) => void;
  onCancel: () => void;
  saving?: boolean;
  avatarPicker?: JSX.Element;
  pictures?: boolean;
}

export function CreateGroupSheet(props: CreateGroupSheetProps) {
  const t = useT();
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [accent, setAccent] = createSignal("");
  const [avatar, setAvatar] = createSignal<string>();
  const [reading, setReading] = createSignal(false);
  let nameInput: HTMLInputElement | undefined;
  onMount(() => nameInput?.focus({ preventScroll: true }));
  return <Sheet title={t("groups-new")} cancelLabel={t("friends-detail-cancel")} submitLabel={t("groups-create")}
    onBack={props.onCancel} onCancel={props.onCancel} submitting={props.saving} submitDisabled={!name().trim() || reading()}
    onSubmit={() => props.onCreate({ name: name().trim(), description: description().trim(), accent: accent() || undefined, avatar: avatar() })}>
    <Stack gap="sm">
      <TextField ref={element => { nameInput = element; }} label={t("groups-name")} value={name()}
        onInput={event => setName(event.currentTarget.value)} disabled={props.saving} required />
      <TextField label={t("groups-description")} value={description()} onInput={event => setDescription(event.currentTarget.value)} />
      <AccentPicker value={accent()} onChange={setAccent} />
      {props.avatarPicker}
      <Show when={props.pictures && !props.avatarPicker}>
        <GroupAvatarPicker name={name()} picture={avatar()} accent={accent()} busy={props.saving}
          onReading={setReading} onChange={picture => setAvatar(picture ?? undefined)} />
      </Show>
    </Stack>
  </Sheet>;
}

export function GroupAvatarPicker(props: {
  name: string;
  picture?: string;
  accent?: string;
  busy?: boolean;
  onReading?: (reading: boolean) => void;
  onChange: (picture: string | null) => void;
}) {
  const t = useT();
  const [state, setState] = createSignal<AvatarPickerState>();
  const [error, setError] = createSignal<string>();
  let active = true;
  onCleanup(() => { active = false; });
  const pick = async (file: File) => {
    setError(undefined);
    const check = checkAvatarFile(file, { maxBytes: PROFILE_AVATAR_MAX_BYTES });
    if (check !== "ok") { setState(check); return; }
    props.onReading?.(true);
    setState("saving");
    try {
      const picture = await readDataUrl(file);
      if (!active) return;
      const result = validateAvatar(picture);
      if (result.ok) props.onChange(picture);
      else setError(t(result.error === "avatar_too_large" ? "profile-error-avatar-too-large" : "profile-error-avatar-invalid"));
    } catch {
      if (active) setError(t("profile-error-avatar-invalid"));
    } finally {
      if (active) { setState(undefined); props.onReading?.(false); }
    }
  };
  return <AvatarPicker name={props.name} initials={memberInitial(props.name)} accent={props.accent} value={props.picture}
    state={props.busy ? "saving" : state() ?? (props.picture ? "preview" : "empty")} error={error()}
    maxBytes={PROFILE_AVATAR_MAX_BYTES} showSave={false} onSave={() => {}} onPick={file => { void pick(file); }}
    canClear={Boolean(error())} onClear={() => {
      setError(undefined);
      setState(undefined);
      if (props.picture) props.onChange(null);
    }} />;
}
