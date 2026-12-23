import { createSignal, Show } from "solid-js";
import type { PeerSnapshot, ProfilePatch } from "../../../peer/api.js";
import { accentFromHex, accentToHex } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { ProfileEditor, type ProfileDraft } from "../profile/profile-editor.jsx";
import { ProfileView } from "../profile/profile-view.jsx";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

export function ProfileTab(props: {
  person: PeerSnapshot["self"];
  canEdit: boolean;
  busy: boolean;
  save: (patch: ProfilePatch) => Promise<boolean>;
}) {
  const t = useT();
  const [edits, setEdits] = createSignal<Partial<ProfileDraft>>({});
  const [saved, setSaved] = createSignal(false);
  const draft = () => ({
    name: props.person.name, bio: props.person.bio ?? "", avatar: "",
    accent: accentToHex(typeof props.person.accent === "number" ? props.person.accent : 0),
    ...edits(),
  });
  const change = (field: keyof ProfileDraft, value: string) => {
    setSaved(false);
    setEdits(previous => ({ ...previous, [field]: value }));
  };
  const save = async () => {
    const { name, bio, avatar, accent } = edits();
    const ok = await props.save({
      name, bio: bio === "" ? null : bio, avatar: avatar === "" ? null : avatar,
      accent: accent === undefined ? undefined : accentFromHex(accent),
    });
    if (ok) {
      setEdits({});
      setSaved(true);
    }
  };
  return (
    <>
      <ProfileView profile={props.person} />
      <PeerKeyDisplay value={props.person.id} />
      <Show when={props.canEdit} fallback={
        <button type="button" class="hx-button hx-button--secondary" disabled>
          {t("panel-not-available", { capability: "peer.setProfile" })}
        </button>
      }>
        <ProfileEditor draft={draft()} status={props.busy ? "saving" : saved() ? "saved" : "editing"}
          accentPicker={
            <label>{t("profile-accent")}
              <input type="color" value={draft().accent} onInput={event => change("accent", event.currentTarget.value)} />
            </label>
          }
          onFieldChange={change} saveDisabled={!Object.keys(edits()).length} onSave={() => { void save(); }} />
      </Show>
    </>
  );
}
