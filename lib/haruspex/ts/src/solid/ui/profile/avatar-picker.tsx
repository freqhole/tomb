import { createUniqueId, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { avatarAccentStyle } from "../people/avatar-accent.js";
import { Icon } from "../primitives/icon/index.jsx";

export type AvatarPickerState = "empty" | "preview" | "too-big" | "wrong-type" | "resized" | "saving" | "saved";

export type AvatarFileCheck = "ok" | "too-big" | "wrong-type";

export const AVATAR_ACCEPT: readonly string[] = ["image/png", "image/webp", "image/jpeg"];
export const AVATAR_MAX_PX = 256;

export function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("could not read avatar"));
    reader.onerror = () => reject(reader.error ?? new Error("could not read avatar"));
    reader.readAsDataURL(file);
  });
}

export function checkAvatarFile(
  file: { size: number; type: string },
  options: { maxBytes: number; accept?: readonly string[] },
): AvatarFileCheck {
  if (!(options.accept ?? AVATAR_ACCEPT).includes(file.type)) return "wrong-type";
  if (file.size > options.maxBytes) return "too-big";
  return "ok";
}

// scales an image down so its longest side is at most maxPx and encodes it as webp
export async function canvasResize(file: Blob, maxPx: number = AVATAR_MAX_PX): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxPx / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas 2d context unavailable");
      context.drawImage(bitmap, 0, 0, width, height);
      return await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas 2d context unavailable");
    context.drawImage(bitmap, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("canvas encode failed"))), "image/webp", 0.9);
    });
  } finally {
    bitmap.close();
  }
}

export interface AvatarPickerClasses {
  root?: string;
  preview?: string;
  image?: string;
  fallback?: string;
  controls?: string;
  button?: string;
  message?: string;
}

export interface AvatarPickerProps {
  value?: string;
  name: string;
  initials: string;
  tone?: string;
  accent?: string;
  state: AvatarPickerState;
  error?: string;
  // a stored picture that cannot be previewed (for example a blob reference) can still be cleared.
  canClear?: boolean;
  maxBytes: number;
  accept?: readonly string[];
  maxPx?: number;
  // when given, picked files are passed through it and the result reaches onPick as the second argument
  resize?: (file: File, maxPx: number) => Promise<Blob>;
  onPick: (file: File, resized?: Blob) => void;
  onClear: () => void;
  class?: string;
  classes?: AvatarPickerClasses;
}

// the picture is saved with the rest of the form, so the picker has no save button of its own.
export function AvatarPicker(props: AvatarPickerProps) {
  const t = useT();
  const id = createUniqueId();
  let input: HTMLInputElement | undefined;
  const values = () => ({ maxKb: Math.round(props.maxBytes / 1024) });
  const showImage = () => Boolean(props.value) && props.state !== "empty";
  const invalid = () => props.state === "too-big" || props.state === "wrong-type";
  const busy = () => props.state === "saving";
  const message = () => {
    if (props.error) return props.error;
    switch (props.state) {
      case "too-big": return t("profile-avatar-too-big", values());
      case "wrong-type":
      case "resized":
      case "saving":
      case "saved": return t(`profile-avatar-${props.state}`);
      default: return t("profile-avatar-hint", values());
    }
  };

  const pick = async (target: HTMLInputElement) => {
    const file = target.files?.[0];
    target.value = "";
    if (!file) return;
    if (!props.resize) return props.onPick(file);
    let resized: Blob | undefined;
    try {
      resized = await props.resize(file, props.maxPx ?? AVATAR_MAX_PX);
    } catch {
      resized = undefined;
    }
    props.onPick(file, resized);
  };

  return (
    <div
      class={joinClasses("hx-avatar-picker", props.classes?.root, props.class)}
      role="group"
      aria-labelledby={`${id}-label`}
      data-state={props.state}
    >
      <span id={`${id}-label`} class="hx-avatar-picker__label">{t("profile-avatar-label")}</span>
      <input
        ref={element => { input = element; }}
        class="hx-avatar-picker__input"
        type="file"
        hidden
        aria-label={t("profile-avatar-choose")}
        accept={(props.accept ?? AVATAR_ACCEPT).join(",")}
        disabled={busy()}
        onChange={event => void pick(event.currentTarget)}
      />
      <button
        type="button"
        class={joinClasses("hx-avatar-picker__preview", props.classes?.preview)}
        style={avatarAccentStyle(props.accent)}
        aria-label={t("profile-avatar-replace")}
        aria-describedby={`${id}-message`}
        title={t("profile-avatar-replace")}
        disabled={busy()}
        onClick={() => input?.click()}
      >
        {/* the shared avatar circle draws the accent ring, the same as everywhere else. */}
        <span class={joinClasses("hx-avatar", props.tone && `hx-avatar--${props.tone}`, "hx-avatar-picker__avatar", showImage() ? undefined : "hx-avatar-picker__fallback", showImage() ? undefined : props.classes?.fallback)}>
          <Show when={showImage()} fallback={<span aria-hidden="true">{props.initials}</span>}>
            <img class={joinClasses("hx-avatar-picker__image", props.classes?.image)} src={props.value} alt={t("profile-avatar-preview", { name: props.name })} />
          </Show>
        </span>
        <span class="hx-avatar-picker__edit" aria-hidden="true"><Icon name="edit" /></span>
      </button>
      <div class={joinClasses("hx-avatar-picker__controls", props.classes?.controls)}>
        <Show
          when={showImage() || props.canClear}
          fallback={
            <button type="button" class={joinClasses("hx-avatar-picker__button", props.classes?.button)} disabled={busy()} onClick={() => input?.click()}>
              {t("profile-avatar-choose")}
            </button>
          }
        >
          <button type="button" class={joinClasses("hx-avatar-picker__button", props.classes?.button)} disabled={busy()} onClick={() => props.onClear()}>
            {t("profile-avatar-clear")}
          </button>
        </Show>
      </div>
      <p
        id={`${id}-message`}
        class={joinClasses("hx-avatar-picker__message", props.classes?.message)}
        role={invalid() || props.error ? "alert" : "status"}
      >
        {message()}
      </p>
    </div>
  );
}
