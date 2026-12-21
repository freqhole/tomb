// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ProfileEditor, type ProfileDraft, type ProfileEditorProps } from "./profile-editor.jsx";
import { ProfileView, type ProfileViewDetails } from "./profile-view.jsx";

describe("ProfileEditor", () => {
  const options = [{ value: "blue", label: "blue" }, { value: "pink", label: "pink" }];
  const initialDraft = { name: "nancy", bio: "radio host", avatar: "reference", accent: "pink" };

  it("reflects host draft updates and forwards edits without treating save as persistence", () => {
    const host = document.createElement("div");
    const [draft, setDraft] = createSignal(initialDraft);
    const onFieldChange = vi.fn((field: keyof ProfileDraft, value: string) => setDraft(before => ({ ...before, [field]: value })));
    const onSave = vi.fn();
    const dispose = render(() => (
      <ProfileEditor draft={draft()} accentOptions={options} translate={key => key} onFieldChange={onFieldChange} onSave={onSave} />
    ), host);
    const accent = host.querySelector("select")!;
    const bio = host.querySelector("textarea")!;
    expect(accent.value).toBe("pink");
    setDraft({ ...initialDraft, bio: "updated by the host", accent: "blue" });
    expect(bio.value).toBe("updated by the host");
    expect(accent.value).toBe("blue");
    accent.value = "";
    accent.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onFieldChange).toHaveBeenCalledExactlyOnceWith("accent", "");

    host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
    dispose();
  });

  it("lets slotted pickers replace the accent select and the avatar field", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <ProfileEditor
        draft={initialDraft} translate={key => key} onFieldChange={vi.fn()} onSave={vi.fn()}
        accentPicker={<div data-testid="swatches" />} avatarPicker={<div data-testid="picker" />}
      />
    ), host);
    expect(host.querySelector("select")).toBeNull();
    expect(host.querySelectorAll("input")).toHaveLength(1);
    expect(host.querySelector('[data-testid="swatches"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="picker"]')).not.toBeNull();
    dispose();
  });

  it("links host validation to the name field and blocks submissions while invalid or saving", () => {
    const host = document.createElement("div");
    const [nameError, setNameError] = createSignal<string | undefined>("name is too long");
    const [status, setStatus] = createSignal<ProfileEditorProps["status"]>("editing");
    const onSave = vi.fn();
    const dispose = render(() => (
      <ProfileEditor
        draft={initialDraft}
        accentOptions={options}
        nameError={nameError()}
        status={status()}
        translate={key => key}
        onFieldChange={vi.fn()}
        onSave={onSave}
      />
    ), host);
    const name = host.querySelector("input")!;
    const submit = () => host.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("name is too long");
    expect(name.getAttribute("aria-describedby")).toBe(alert?.id);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    submit();
    expect(onSave).not.toHaveBeenCalled();

    setNameError(undefined);
    setStatus("saving");
    expect(name.hasAttribute("aria-describedby")).toBe(false);
    expect(host.querySelector("fieldset")?.disabled).toBe(true);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("saving");
    submit();
    expect(onSave).not.toHaveBeenCalled();

    setStatus("saved");
    expect(host.querySelector("fieldset")?.disabled).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("saved");
    dispose();
  });
});

describe("ProfileView", () => {
  it("shows independently supplied fields and removes details when withheld by the host", () => {
    const host = document.createElement("div");
    const [profile, setProfile] = createSignal<ProfileViewDetails | undefined>({ bio: "a disclosed bio" });
    const [showAvatar, setShowAvatar] = createSignal(false);
    const dispose = render(() => (
      <ProfileView profile={profile()} avatar={showAvatar() ? <span>avatar preview</span> : undefined} translate={key => key} />
    ), host);
    expect(host.textContent).toBe("titlea disclosed bio");
    setProfile(undefined);
    expect(host.textContent).toBe("titleempty");
    setShowAvatar(true);
    expect(host.textContent).toBe("titleavatar preview");
    expect(host.querySelector("form, button, input")).toBeNull();
    dispose();
  });
});
