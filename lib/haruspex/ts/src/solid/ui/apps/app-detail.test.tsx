// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { FREQHOLE_ROLE_HIERARCHY } from "../../../permissions/role-table.js";
import { makeAdminRequestTrust } from "../../../testing/fixtures/knock-fixtures.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { AppDetail, type AppDetailActions, type AppDetailProps } from "./app-detail.jsx";
import { AppInviteSheet } from "./app-invite-sheet.jsx";
import type { AppView } from "./app-directory.js";
import { withAdminRequestTrust } from "./app-knock-trust.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function mount(app: AppView, actions: AppDetailActions, friends?: AppDetailProps["friends"], friendIdentity?: AppDetailProps["friendIdentity"]) {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
      <AppDetail app={app} actions={actions} friends={friends} friendIdentity={friendIdentity} username="nancy" selfId="nancy" onBack={() => {}} />
    </UiI18nProvider>
  ), host);
  cleanup = () => { dispose(); host.remove(); };
  return host;
}

const button = (host: HTMLElement, label: string) =>
  Array.from(host.querySelectorAll("button")).find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);

it("sends the full access request at the scalar limit and refuses one code point more", () => {
  const onKnock = vi.fn();
  const host = mount({ id: "playlistz", name: "playlistz", access: "none" }, { onKnock });
  const message = host.querySelector("textarea")!;
  const intro = `${"𝄞\n".repeat(499)}𝄞𝄞`;
  message.value = `${intro}𝄞`;
  message.dispatchEvent(new Event("input", { bubbles: true }));
  host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(onKnock).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("request-intro-too-long:1000");
  message.value = intro;
  message.dispatchEvent(new Event("input", { bubbles: true }));
  host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(onKnock).toHaveBeenCalledExactlyOnceWith("playlistz", { username: "nancy", message: intro });
});

it("lets an admin decide pending requests and hides admin sections from members", () => {
  const onKnockDecision = vi.fn();
  const knock = { id: "k1", person: { id: "agnes", name: "agnes", initials: "A", tone: "pink" as const, description: "" }, message: "hi" };
  const host = mount({ id: "freqhole", name: "freqhole", access: "admin", knocks: [knock], members: [] }, { onKnockDecision });
  button(host, "apps-knock-decline")!.click();
  expect(onKnockDecision).toHaveBeenCalledWith("freqhole", "k1", "decline");
  cleanup?.();
  const member = mount({ id: "skein", name: "skein", access: "member", knocks: [knock] }, { onKnockDecision });
  expect(button(member, "apps-knock-decline")).toBeUndefined();
});

it("requires confirmation before blocking an app member and hides the action from non-admins", () => {
  const onMemberRole = vi.fn();
  const app: AppView = {
    id: "music", name: "music", access: "admin", roles: FREQHOLE_ROLE_HIERARCHY,
    members: [
      { person: { id: "sluggo", name: "sluggo", initials: "S", tone: "pink", description: "" }, role: "member" },
      { person: { id: "root", name: "agnes", initials: "A", tone: "pink", description: "" }, role: "root" },
    ],
  };
  const host = mount(app, { onMemberRole });
  Array.from(host.querySelectorAll("[data-accordion-title]")).find(title => title.textContent === "apps-members")!.closest("button")!.click();
  const block = button(host, "requests-action-block")!;
  block.click();
  expect(onMemberRole).not.toHaveBeenCalled();
  button(host, "apps-edit-cancel")!.click();
  expect(host.querySelector(".hx-flow-notice")).toBeNull();
  block.click();
  button(host.querySelector<HTMLElement>(".hx-flow-notice")!, "requests-action-block")!.click();
  expect(onMemberRole).toHaveBeenCalledExactlyOnceWith("music", "sluggo", "blocked");
  expect(button(host.querySelector<HTMLElement>('[data-member="root"]')!, "requests-action-block")).toBeUndefined();

  cleanup?.();
  const viewer = mount({ ...app, access: "member" }, { onMemberRole });
  expect(button(viewer, "requests-action-block")).toBeUndefined();
});

it("shows the admitted contact card and authority trust on the app page", () => {
  const knock = {
    id: "k1",
    person: { id: "node-agnes", name: "agnes", initials: "A", tone: "pink" as const, description: "" },
    trust: { friend: true },
  };
  const directory = withAdminRequestTrust({
    apps: [{ id: "freqhole", name: "freqhole", access: "admin", knocks: [knock] }],
  }, "freqhole", [{
    id: "k1",
    nodeId: "node-agnes",
    name: "agnes",
    message: "",
    status: "pending",
    createdAt: 1,
    trust: makeAdminRequestTrust({ requesterIdentity: "verified-agnes", otherApps: [{ app: "skein", role: "viewer" }] }),
    profile: { name: "agnes ritz", bio: "paints comics", avatar: null, accent: 0 },
  }]);
  const host = mount(directory.apps[0]!, {});

  expect(host.textContent).toContain("apps-knock-other-apps:skein");
  expect(host.textContent).not.toContain("apps-knock-new");
  expect(host.querySelector(".hx-app-knock .hx-person__name")?.textContent).toBe("agnes ritz");
  expect(host.querySelector(".hx-app-knock .hx-person__bio")?.textContent).toBe("paints comics");
});

it("shows an invite loading error on the app detail", () => {
  const host = mount({ id: "music", name: "music", access: "admin", inviteError: true }, {});
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("apps-invites-load-failed");
});

it.each([true, false])("creates a separate bound invite and reports delivery success=%s", async success => {
  const person = { id: "friend-key", name: "sluggo", initials: "S", tone: "pink" as const, description: "" };
  const identity = `ed25519-v1:${"ab".repeat(32)}`;
  const expiry = Date.now() + 2 * 3_600_000 + 600_000;
  const onCreateInvite = vi.fn(async (_app: string, draft: { recipient?: string; role: string }) => ({
    id: draft.recipient ? "bound-id" : "unbound-id", role: draft.role,
    link: draft.recipient ? "bound-link" : "unbound-link", status: "open" as const, uses: 0, expiresAt: expiry,
    ...(draft.recipient ? { maxUses: 1, recipient: draft.recipient } : {}),
  }));
  const onSendInvite = vi.fn(async () => success
    ? { ok: true as const }
    : { ok: false as const, reason: "unreachable" as const, detail: "unreachable" });
  const host = mount(
    { id: "music", name: "music", access: "admin", members: [] },
    { onCreateInvite, onSendInvite },
    [{ person, presence: "online" }],
    () => identity,
  );
  button(host, "apps-invite-add")!.click();
  button(host, "apps-invite-create")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(onCreateInvite).toHaveBeenCalledWith("music", { role: "viewer", expiresInDays: 7, maxUses: 1 });
  button(host, "apps-invite-send")!.click();
  expect(host.textContent).toContain("sluggo");
  button(host, "groups-send-invite")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(onCreateInvite).toHaveBeenLastCalledWith("music", { role: "viewer", maxUses: 1, recipient: identity, expiresInHours: 2 });
  expect(onSendInvite).toHaveBeenCalledWith("music", "bound-id", identity);
  expect(host.textContent).toContain("apps-invite-only-for:sluggo");
  expect(host.textContent).toContain("unbound-link");
  expect(host.textContent?.includes("apps-invite-sent:sluggo")).toBe(success);
  expect(host.textContent?.includes("apps-invite-send-failed")).toBe(!success);
});

it("does not issue or send a bound invite without a verified friend identity", async () => {
  const person = { id: "node-id", name: "sluggo", initials: "S", tone: "pink" as const, description: "" };
  const onCreateInvite = vi.fn(async () => ({ id: "unbound", role: "viewer", link: "unbound-link", status: "open" as const, uses: 0 }));
  const onSendInvite = vi.fn(async () => ({ ok: true as const }));
  const host = mount({ id: "music", name: "music", access: "admin" }, { onCreateInvite, onSendInvite }, [{ person, presence: "online" }]);
  button(host, "apps-invite-add")!.click();
  button(host, "apps-invite-create")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  button(host, "apps-invite-send")!.click();
  button(host, "groups-send-invite")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(onCreateInvite).toHaveBeenCalledTimes(1);
  expect(onSendInvite).not.toHaveBeenCalled();
  expect(host.textContent).toContain("apps-invite-send-failed");
  expect(host.textContent).toContain("unbound-link");
});

it("labels a reopened bound invite rather than describing it as open to anyone", () => {
  const person = { id: "friend", name: "sluggo", initials: "S", tone: "pink" as const, description: "" };
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
    <AppInviteSheet app="music" roles={["viewer"]} invite={{
      id: "bound", role: "viewer", link: "bound-link", status: "open", uses: 0, maxUses: 1, recipient: "identity",
    }} friends={[{ person, presence: "online" }]} friendIdentity={() => "identity"}
    onCreate={async () => undefined} onSend={async () => ({ ok: true })} onClose={() => {}} />
  </UiI18nProvider>, host);
  cleanup = () => { dispose(); host.remove(); };
  expect(host.textContent).toContain("apps-invite-ready-bound:music,groups-role-viewer");
  expect(host.textContent).toContain("apps-invite-only-for:sluggo");
  expect(host.textContent).not.toContain("apps-invite-ready-detail");
  expect(button(host, "apps-invite-send")).toBeUndefined();
});
