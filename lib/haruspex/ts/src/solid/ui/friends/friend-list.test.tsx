// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { FriendList } from "./friend-list.jsx";

const offline: FriendView = {
  person: { id: "rollo", name: "rollo", initials: "R", tone: "green", description: "here for a chat" },
  presence: "offline",
  lastSeen: "yesterday",
  alias: "rollo next door",
  muted: true,
};
const online: FriendView = {
  person: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  presence: "online",
};

it("preserves supplied group order and dispatches actions for the selected friend", () => {
  const model: FriendListViewModel = {
    groups: [
      { id: "offline", heading: "offline friends", friends: [offline] },
      { id: "online", heading: "online friends", friends: [online] },
    ],
  };
  const host = document.createElement("div");
  document.body.append(host);
  const onAction = vi.fn();
  const dispose = render(() => <FriendList model={model} onAction={onAction} classes={{ presence: { label: "test-presence" } }} />, host);

  expect(Array.from(host.querySelectorAll("h4"), heading => heading.textContent)).toEqual(["offline friends", "online friends"]);
  expect(Array.from(host.querySelectorAll(".test-presence"), label => label.textContent)).toEqual(["offline", "online"]);
  expect(host.textContent).toContain("last seen yesterday");
  expect(host.textContent).toContain("muted");
  const summary = host.querySelector<HTMLElement>('summary[aria-label="actions for rollo next door"]');
  summary?.click();
  expect(summary?.parentElement?.hasAttribute("open")).toBe(true);
  const actions = summary?.parentElement?.querySelectorAll("button");
  expect(actions).toHaveLength(4);
  actions?.forEach(button => button.click());
  expect(onAction.mock.calls).toEqual(["alias", "mute", "block", "remove"].map(action => [action, "rollo"]));
  dispose();
  host.remove();
});

it("shows the empty state instead of empty groups", () => {
  const host = document.createElement("div");
  const dispose = render(() => <FriendList model={{ groups: [{ id: "online", heading: "online", friends: [] }] }} />, host);

  expect(host.querySelector("ul")).toBeNull();
  expect(host.textContent).toContain("no friends yet");
  dispose();
});
