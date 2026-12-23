// @vitest-environment jsdom

import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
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
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button")!.click();
    const name = host.querySelector<HTMLInputElement>('.hx-profile-editor input:not([type="color"])')!;
    name.value = "new name";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector(".hx-profile-tab__view")).not.toBeNull());

    expect(save).toHaveBeenCalledWith({ name: "new name" });
    expect(host.querySelector(".hx-person__name")?.textContent).toBe("new name");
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
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button")!.click();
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
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button")!.click();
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
    host.querySelector<HTMLButtonElement>(".hx-profile-tab__header button")!.click();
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
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(".hx-profile-tab__header button")));
  } finally {
    dispose();
    host.remove();
  }
});
