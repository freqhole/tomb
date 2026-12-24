// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { FriendListViewModel } from "../../../panel/view-models/friend-list.js";
import type { GroupResult, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { GroupsTab } from "./groups-tab.jsx";

const owner = { id: `ed25519-v1:${"1234abcd".repeat(8)}`, name: "nancy", initials: "N", tone: "pink" as const, description: "" };
const sluggo = { id: `ed25519-v1:${"abcd1234".repeat(8)}`, name: "sluggo", initials: "S", tone: "blue" as const, description: "" };
const fritzi = { id: `ed25519-v1:${"fedc4321".repeat(8)}`, name: "fritzi", initials: "F", tone: "green" as const, description: "" };
const groupCard = { id: "group-one", name: "record club", description: "music friends", role: "admin" as const, owner };
const ownedGroup = {
  ...groupCard,
  members: [
    { person: owner, role: "admin", lifetime: { kind: "forever" } },
    { person: sluggo, role: "member", lifetime: { kind: "forever" } },
  ],
  pendingInvites: [],
};
const invite = { id: "invite-one", group: { ...groupCard, role: "member" as const } };
const secondInvite = { id: "invite-two", group: { ...groupCard, name: "neighbors", role: "member" as const } };
const friendList = {
  groups: [{ id: "all", heading: "all", friends: [
    { person: sluggo, presence: "online" },
    { person: fritzi, presence: "offline" },
  ] }],
} as unknown as FriendListViewModel;
const snapshot = (owned: readonly unknown[] = [], memberOf: readonly unknown[] = [], invites: readonly unknown[] = []) =>
  ({ owned, memberOf, invites }) as unknown as PeerGroupsSnapshot;

function actions() {
  return {
    create: vi.fn(async () => ({ ok: true as const, value: "group-new" })),
    rename: vi.fn(async () => ({ ok: true as const })),
    invite: vi.fn(async (): Promise<GroupResult<string>> => ({ ok: true, value: "invite-new" })),
    removeMember: vi.fn(async () => ({ ok: true as const })),
    delete: vi.fn(async () => ({ ok: true as const })),
    respondToInvite: vi.fn(async () => ({ ok: true as const })),
    leave: vi.fn(async () => ({ ok: true as const })),
  };
}

function mount(data: PeerGroupsSnapshot, groups = actions(), friends = friendList) {
  const host = document.body.appendChild(document.createElement("div"));
  const [selectedId, onSelectedIdChange] = createSignal<string>();
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}>
      <GroupsTab snapshot={data} friends={friends} groups={groups}
        selectedId={selectedId} onSelectedIdChange={onSelectedIdChange} />
    </UiI18nProvider>
  ), host);
  return { host, dispose, groups };
}

it("shows owner controls and limits the invite picker to friends who are not members", async () => {
  const ui = mount(snapshot([ownedGroup]));
  try {
    ui.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    expect(ui.host.textContent).toContain("sluggo");
    ui.host.querySelector<HTMLButtonElement>('[data-tour="group-invite-picker"]')?.click();
    expect(ui.host.querySelector('[data-tour="group-invite-picker"]')?.textContent).toContain("groups-invite-picker");
    expect(ui.host.textContent).toContain("fritzi");
    expect(ui.host.textContent).not.toContain("butch");
    Array.from(ui.host.querySelectorAll<HTMLElement>(".hx-group-panel__row"))
      .find(row => row.textContent?.includes("fritzi"))
      ?.querySelector<HTMLButtonElement>("button")?.click();
    await vi.waitFor(() => expect(ui.groups.invite).toHaveBeenCalledWith("group-one", fritzi.id));
    ui.host.querySelector<HTMLButtonElement>('[aria-label="groups-remove-member"]')?.click();
    ui.host.querySelector<HTMLButtonElement>(".hx-flow-notice .hx-button--danger")?.click();
    await vi.waitFor(() => expect(ui.groups.removeMember).toHaveBeenCalledOnce());
    expect(ui.groups.removeMember).toHaveBeenCalledWith("group-one", sluggo.id);
  } finally {
    ui.dispose();
    ui.host.remove();
  }
});

it("lists owned and joined groups newest first, searchable, with no open button", () => {
  const older = { ...groupCard, id: "older", name: "old club", createdAt: "2024-01-01T00:00:00Z" };
  const newer = { ...groupCard, id: "newer", name: "new club", role: "member" as const, createdAt: "2025-06-01T00:00:00Z" };
  const ui = mount(snapshot([{ ...ownedGroup, ...older }], [newer]));
  try {
    const names = () => Array.from(ui.host.querySelectorAll('[role="listitem"] .hx-person__name')).map(node => node.textContent);
    expect(names()).toEqual(["new club", "old club"]);
    expect(ui.host.textContent).toContain("groups-created-on");
    expect(Array.from(ui.host.querySelectorAll("button")).some(button => button.textContent === "groups-open")).toBe(false);
    const search = ui.host.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = "old";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(names()).toEqual(["old club"]);
  } finally {
    ui.dispose();
    ui.host.remove();
  }
});

it("keeps member details private and lets a member leave", async () => {
  const memberGroup = { ...groupCard, role: "member" as const };
  const ui = mount(snapshot([], [memberGroup]));
  try {
    ui.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    expect(ui.host.textContent).toContain("groups-owner");
    expect(ui.host.textContent).not.toContain("groups-members");
    ui.host.querySelector<HTMLButtonElement>(".hx-button--danger")?.click();
    Array.from(ui.host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "groups-confirm-leave")?.click();
    await vi.waitFor(() => expect(ui.groups.leave).toHaveBeenCalledWith("group-one"));
  } finally {
    ui.dispose();
    ui.host.remove();
  }
});

it("creates, renames, and deletes groups through their confirmation controls", async () => {
  const ui = mount(snapshot([ownedGroup]));
  try {
    const toggle = ui.host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    const createName = ui.host.querySelector<HTMLInputElement>("input[required]")!;
    createName.value = " new group ";
    createName.dispatchEvent(new Event("input", { bubbles: true }));
    expect(createName.value).toBe(" new group ");
    ui.host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ui.groups.create).toHaveBeenCalledWith("new group", { description: "" }));
    await vi.waitFor(() => expect(ui.host.querySelector("input[required]")).toBeNull());

    ui.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    Array.from(ui.host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "groups-rename")?.click();
    const renameName = ui.host.querySelector<HTMLInputElement>("form input")!;
    renameName.value = " new name ";
    renameName.dispatchEvent(new Event("input", { bubbles: true }));
    ui.host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ui.groups.rename).toHaveBeenCalledWith("group-one", "new name"));

    Array.from(ui.host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "groups-delete")?.click();
    Array.from(ui.host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "groups-delete-confirm")?.click();
    await vi.waitFor(() => expect(ui.groups.delete).toHaveBeenCalledWith("group-one"));
  } finally {
    ui.dispose();
    ui.host.remove();
  }
});

it("reports invalid stored peer ids when inviting or removing", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const badPerson = { ...fritzi, id: "invalid" };
  const friends = {
    ...friendList,
    groups: friendList.groups.map(group => ({
      ...group,
      friends: group.friends.map(friend => friend.person.id === fritzi.id ? { ...friend, person: badPerson } : friend),
    })),
  };
  const badGroup = { ...ownedGroup, members: [...ownedGroup.members, { ...ownedGroup.members[1], person: badPerson }] };
  const inviteUi = mount(snapshot([ownedGroup]), actions(), friends);
  const removeUi = mount(snapshot([badGroup]));
  try {
    inviteUi.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    inviteUi.host.querySelector<HTMLButtonElement>('[data-tour="group-invite-picker"]')?.click();
    Array.from(inviteUi.host.querySelectorAll<HTMLElement>(".hx-group-panel__row"))
      .find(row => row.textContent?.includes("fritzi"))?.querySelector<HTMLButtonElement>("button")?.click();
    expect(inviteUi.host.querySelector('[role="alert"]')?.textContent).toBe("groups-error-failed");
    expect(inviteUi.groups.invite).not.toHaveBeenCalled();

    removeUi.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    Array.from(removeUi.host.querySelectorAll<HTMLElement>(".hx-group-panel__row"))
      .find(row => row.textContent?.includes("fritzi"))?.querySelector<HTMLButtonElement>("button")?.click();
    removeUi.host.querySelector<HTMLButtonElement>(".hx-flow-notice .hx-button--danger")?.click();
    expect(removeUi.host.querySelector('[role="alert"]')?.textContent).toBe("groups-error-failed");
    expect(removeUi.groups.removeMember).not.toHaveBeenCalled();
  } finally {
    inviteUi.dispose();
    removeUi.dispose();
    inviteUi.host.remove();
    removeUi.host.remove();
    log.mockRestore();
  }
});

it("accepts incoming invitations and retries an unreachable friend invite", async () => {
  const incoming = mount(snapshot([], [], [invite, secondInvite]));
  try {
    incoming.host.querySelector<HTMLButtonElement>(".hx-button--primary")?.click();
    await vi.waitFor(() => expect(incoming.groups.respondToInvite).toHaveBeenCalledWith("invite-one", "accept"));
    incoming.host.querySelectorAll<HTMLElement>(".hx-flow-notice")[1]
      ?.querySelector<HTMLButtonElement>(".hx-button--secondary")?.click();
    await vi.waitFor(() => expect(incoming.groups.respondToInvite).toHaveBeenCalledWith("invite-two", "decline"));
  } finally {
    incoming.dispose();
    incoming.host.remove();
  }

  const api = actions();
  api.invite
    .mockResolvedValueOnce({ ok: false, reason: "unreachable", detail: "offline" })
    .mockResolvedValueOnce({ ok: true, value: "invite-new" });
  const ui = mount(snapshot([ownedGroup]), api);
  try {
    ui.host.querySelector<HTMLButtonElement>(".hx-open-row")?.click();
    ui.host.querySelector<HTMLButtonElement>('[data-tour="group-invite-picker"]')?.click();
    Array.from(ui.host.querySelectorAll<HTMLElement>(".hx-group-panel__row"))
      .find(row => row.textContent?.includes("fritzi"))
      ?.querySelector<HTMLButtonElement>("button")?.click();
    await vi.waitFor(() => expect(ui.host.textContent).toContain("groups-invite-unreachable"));
    Array.from(ui.host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "groups-invite-retry")?.click();
    await vi.waitFor(() => expect(api.invite).toHaveBeenCalledTimes(2));
  } finally {
    ui.dispose();
    ui.host.remove();
  }
});
