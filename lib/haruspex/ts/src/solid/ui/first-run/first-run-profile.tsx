import { createMemo, createSignal, onCleanup } from "solid-js";
import { PROFILE_AVATAR_MAX_BYTES, validateAvatar, validateBio, validateDisplayName } from "../../../social/profile/values.js";
import { useT } from "../i18n/context.jsx";
import { joinClasses } from "../join-classes.js";
import { memberInitial } from "../people/member-avatar-stack.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { AccentPicker } from "../profile/accent-picker.jsx";
import { AvatarPicker, canvasResize, checkAvatarFile, readDataUrl, type AvatarPickerState } from "../profile/avatar-picker.jsx";
import { ProfileEditor, type ProfileDraft } from "../profile/profile-editor.jsx";

export function FirstRunProfile(props: {
  model: Pick<ProfileDraft, "name"> & Partial<ProfileDraft>;
  onChange: (field: keyof ProfileDraft, value: string) => void;
  onNext: () => void;
  onBack: () => void;
  classes?: Partial<Record<"preview" | "name" | "feedback" | "action", string>>;
}) {
  const t = useT();
  const [nameTouched, setNameTouched] = createSignal(false);
  const [avatarState, setAvatarState] = createSignal<AvatarPickerState | "invalid">();
  let pick = 0;
  onCleanup(() => { pick++; });
  const draft = () => ({ bio: "", avatar: "", accent: "", ...props.model });
  const pickerState = () => {
    const state = avatarState();
    return state && state !== "invalid" ? state : draft().avatar ? "preview" : "empty";
  };
  const name = createMemo(() => validateDisplayName(draft().name));
  const bio = createMemo(() => validateBio(draft().bio));
  const nameValid = () => {
    const result = name();
    return result.ok && result.value !== "";
  };
  const errors = () => {
    const result = bio();
    return {
      name: nameTouched() && !nameValid() ? t("first-run-error-invalid-name") : undefined,
      bio: result.ok ? undefined : result.error === "bio_too_long" ? t("profile-error-bio-too-long")
        : result.error === "bio_too_many_lines" ? t("profile-error-bio-too-many-lines") : t("profile-error-bio-forbidden-character"),
    };
  };
  const pickAvatar = async (file: File) => {
    const attempt = ++pick;
    const check = checkAvatarFile(file, { maxBytes: PROFILE_AVATAR_MAX_BYTES });
    if (check !== "ok") return setAvatarState(check);
    setAvatarState("saving");
    try {
      const image = await readDataUrl(await canvasResize(file));
      if (attempt !== pick) return;
      const result = validateAvatar(image);
      if (!result.ok) return setAvatarState(result.error === "avatar_too_large" ? "too-big" : "invalid");
      props.onChange("avatar", image);
      setAvatarState("resized");
    } catch {
      if (attempt === pick) setAvatarState("invalid");
    }
  };

  return (
    <ProfileEditor
      draft={draft()}
      hideHeading
      nameRequired
      nameHint={t("first-run-name-detail")}
      presentation={
        // before a name, the card shows a "?" avatar, so it reads as a preview rather than an empty input.
        <div class={joinClasses("hx-first-run__preview", props.classes?.preview)} aria-label={t("first-run-profile-preview")} role="group">
          <HxPresentationCard card={{ ...draft(), initials: draft().name.trim() ? undefined : "?" }} />
        </div>
      }
      submitLabel={t("first-run-action-confirm-name")}
      cancelLabel={t("first-run-action-back")}
      errors={errors()}
      saveDisabled={!nameValid() || !bio().ok || avatarState() === "invalid" ||
        avatarState() === "saving" || avatarState() === "wrong-type" || avatarState() === "too-big"}
      onFieldChange={(field, value) => {
        if (field === "name") setNameTouched(true);
        props.onChange(field, value);
      }}
      onSave={props.onNext}
      onCancel={props.onBack}
      classes={{ field: props.classes?.name, feedback: props.classes?.feedback, submit: props.classes?.action }}
      accentPicker={<AccentPicker value={draft().accent} onChange={value => props.onChange("accent", value)} />}
      avatarPicker={<AvatarPicker
        name={draft().name}
        initials={memberInitial(draft().name)}
        state={pickerState()}
        value={draft().avatar}
        accent={draft().accent}
        error={avatarState() === "invalid" ? t("profile-error-avatar-invalid") : undefined}
        canClear={avatarState() === "invalid"}
        showSave={false}
        maxBytes={PROFILE_AVATAR_MAX_BYTES}
        onPick={file => { void pickAvatar(file); }}
        onSave={props.onNext}
        onClear={() => {
          pick++;
          setAvatarState(undefined);
          props.onChange("avatar", "");
        }}
      />}
    />
  );
}
