// @vitest-environment jsdom

import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { accentToHex } from "../../../state/accent-color.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { ProfileTab } from "./profile-tab.jsx";

it("keeps the resolved profile update visible while the peer snapshot is stale", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const save = vi.fn(async () => ({ ok: true as const }));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}>
      <ProfileTab
        person={{ id: "peer-id", name: "old name", avatar: `blake3:${"0".repeat(64)}`, initials: "O", tone: "blue", description: "" }}
        canEdit={true}
        busy={false}
        save={save}
      />
    </UiI18nProvider>
  ), host);

  try {
    expect(host.querySelector(".hx-peer-key code")?.getAttribute("title")).toBe("peer-id");
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    expect(host.querySelector(".hx-peer-key")).toBeNull();
    const name = host.querySelector<HTMLInputElement>('.hx-profile-editor input:not([type="color"])')!;
    name.value = "new name";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector(".hx-profile-tab__view")).not.toBeNull());

    expect(save).toHaveBeenCalledWith({ name: "new name" });
    expect(host.querySelector(".hx-person__name")?.textContent).toBe("new name");
    expect(host.querySelector(".hx-peer-key code")?.getAttribute("title")).toBe("peer-id");
    expect(host.querySelector(".hx-profile-tab__saved")?.textContent).toBe("profile-saved");
  } finally {
    dispose();
    host.remove();
  }
});

it("keeps a stored avatar unless the user clears it", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const avatar = `blake3:${"0".repeat(64)}`;
  const save = vi.fn(async () => ({ ok: true as const }));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}>
      <ProfileTab
        person={{ id: "peer-id", name: "old name", avatar, initials: "O", tone: "blue", description: "" }}
        canEdit={true}
        busy={false}
        save={save}
      />
    </UiI18nProvider>
  ), host);

  try {
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    host.querySelector<HTMLButtonElement>(".hx-avatar-picker__button:not(.hx-avatar-picker__save)")!.click();
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector(".hx-profile-tab__view")).not.toBeNull());
    expect(save).toHaveBeenCalledWith({ avatar: null });
  } finally {
    dispose();
    host.remove();
  }
});

it("keeps the saved profile through a stale snapshot and reconciles when it catches up", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const initial = { id: "peer-id", name: "old name", initials: "O", tone: "blue" as const, description: "" };
  const [person, setPerson] = createSignal(initial);
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}>
      <ProfileTab person={person()} canEdit={true} busy={false} save={async () => ({ ok: true })} />
    </UiI18nProvider>
  ), host);

  try {
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    const name = host.querySelector<HTMLInputElement>('.hx-profile-editor input:not([type="color"])')!;
    name.value = "new name";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector(".hx-person__name")?.textContent).toBe("new name"));

    setPerson({ ...initial, bio: "unrelated newer field" });
    expect(host.querySelector(".hx-person__name")?.textContent).toBe("new name");
    setPerson({ ...initial, name: "new name", initials: "N", bio: "unrelated newer field" });
    expect(host.querySelector(".hx-person__name")?.textContent).toBe("new name");
  } finally {
    dispose();
    host.remove();
  }
});

it("keeps typed validation errors in edit mode and cancels with focus restored", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const save = vi.fn(async () => ({
    ok: false as const,
    reason: "invalid_profile" as const,
    error: "display_name_too_long" as const,
    detail: "profile not changed",
  }));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}>
      <ProfileTab
        person={{ id: "peer-id", name: "old name", initials: "O", tone: "blue", description: "" }}
        canEdit={true}
        busy={false}
        save={save}
      />
    </UiI18nProvider>
  ), host);

  try {
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    const name = host.querySelector<HTMLInputElement>('.hx-profile-editor input:not([type="color"])')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(name));
    name.value = "a display name that is too long";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("profile-error-display-name-too-long"));
    expect(name.value).toBe("a display name that is too long");
    expect(host.querySelector(".hx-profile-tab__view")).toBeNull();

    name.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(host.querySelector(".hx-profile-tab__view")).not.toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".hx-profile-tab__header button:last-child")));
  } finally {
    dispose();
    host.remove();
  }
});

it("edits the accent with presets, a custom color, and a clear option", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const save = vi.fn(async () => ({ ok: true as const }));
  const dispose = render(() => (
    <ProfileTab
      person={{ id: "peer-id", name: "nancy", initials: "N", tone: "pink", description: "", accent: 0xff8fe0 }}
      canEdit={true} busy={false} save={save}
    />
  ), host);

  try {
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    const picker = host.querySelector<HTMLElement>(".hx-accent-picker")!;
    for (const tone of ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"]) {
      picker.style.setProperty(`--hx-avatar-${tone}`, accentToHex(tone === "blue" ? 0xa7d6ff : 0xff8fe0));
    }
    const trigger = picker.querySelector<HTMLButtonElement>(".hx-accent-picker__trigger")!;
    const choices = picker.querySelector<HTMLElement>(".hx-accent-picker__choices")!;
    picker.querySelector<HTMLElement>("span")!.click();
    expect(choices.hidden).toBe(true);

    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    picker.querySelector<HTMLButtonElement>(".hx-accent-swatch--blue")!.click();
    expect(choices.hidden).toBe(true);
    const expected = document.createElement("span");
    expected.style.backgroundColor = accentToHex(0xa7d6ff);
    expect(trigger.style.backgroundColor).toBe(expected.style.backgroundColor);
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    picker.querySelector<HTMLButtonElement>(".hx-accent-swatch--none")!.click();
    expect(trigger.style.backgroundColor).toBe("");
    expect(picker.querySelector(".hx-accent-picker__trigger svg")).not.toBeNull();

    trigger.click();
    const custom = picker.querySelector<HTMLInputElement>('input[type="color"]')!;
    expect(custom.parentElement?.hasAttribute("data-selected")).toBe(false);
    custom.value = accentToHex(0x123456);
    custom.dispatchEvent(new Event("input", { bubbles: true }));
    expect(custom.parentElement?.getAttribute("data-selected")).toBe("true");
    expected.style.backgroundColor = custom.value;
    expect(trigger.style.backgroundColor).toBe(expected.style.backgroundColor);
    custom.value = accentToHex(0xa7d6ff);
    custom.dispatchEvent(new Event("input", { bubbles: true }));
    expect(custom.parentElement?.hasAttribute("data-selected")).toBe(false);
    expect(picker.querySelector(".hx-accent-swatch--blue")?.getAttribute("aria-checked")).toBe("true");
    custom.value = accentToHex(0x123456);
    custom.dispatchEvent(new Event("input", { bubbles: true }));
    custom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(choices.hidden).toBe(true);
    expect(host.querySelector(".hx-profile-editor")).not.toBeNull();
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(choices.hidden).toBe(true);
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith({ accent: 0x123456 }));
  } finally {
    dispose();
    host.remove();
  }
});

it("clears an existing accent", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const save = vi.fn(async () => ({ ok: true as const }));
  const dispose = render(() => (
    <ProfileTab
      person={{ id: "peer-id", name: "nancy", initials: "N", tone: "pink", description: "", accent: 0xff8fe0 }}
      canEdit={true} busy={false} save={save}
    />
  ), host);
  try {
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button:last-child")!.click();
    const picker = host.querySelector<HTMLElement>(".hx-accent-picker")!;
    for (const tone of ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"]) {
      picker.style.setProperty(`--hx-avatar-${tone}`, accentToHex(0xff8fe0));
    }
    host.querySelector<HTMLButtonElement>(".hx-accent-picker__trigger")!.click();
    host.querySelector<HTMLButtonElement>(".hx-accent-swatch--none")!.click();
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith({ accent: null }));
  } finally {
    dispose();
    host.remove();
  }
});
