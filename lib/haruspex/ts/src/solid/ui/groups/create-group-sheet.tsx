import { createSignal, onMount, Show, type JSX } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { Sheet } from "../patterns/screen/index.jsx";
import { Stack, TextField } from "../primitives/index.js";
import { AccentPicker } from "../profile/accent-picker.jsx";
import type { CreateGroupDraft } from "./create-group.jsx";

export interface CreateGroupSheetProps {
  onCreate: (draft: CreateGroupDraft) => void;
  onCancel: () => void;
  saving?: boolean;
  avatarPicker?: JSX.Element;
}

export function CreateGroupSheet(props: CreateGroupSheetProps) {
  const t = useT();
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [accent, setAccent] = createSignal("");
  let nameInput: HTMLInputElement | undefined;
  onMount(() => nameInput?.focus({ preventScroll: true }));
  return <Sheet title={t("groups-new")} cancelLabel={t("friends-detail-cancel")} submitLabel={t("groups-create")}
    onBack={props.onCancel} onCancel={props.onCancel} submitting={props.saving} submitDisabled={!name().trim()}
    onSubmit={() => props.onCreate({ name: name().trim(), description: description().trim(), accent: accent() || undefined })}>
    <Stack gap="sm">
      <TextField ref={element => { nameInput = element; }} label={t("groups-name")} value={name()}
        onInput={event => setName(event.currentTarget.value)} disabled={props.saving} required />
      <TextField label={t("groups-description")} value={description()} onInput={event => setDescription(event.currentTarget.value)} />
      <AccentPicker value={accent()} onChange={setAccent} />
      <Show when={props.avatarPicker}>{props.avatarPicker}</Show>
    </Stack>
  </Sheet>;
}
