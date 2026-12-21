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
  expect(host.textContent).toContain("last seen \u2068yesterday\u2069");
  const summary = host.querySelector<HTMLElement>('summary[aria-label="actions for \u2068rollo next door\u2069"]');
  summary?.click();
  expect(summary?.parentElement?.hasAttribute("open")).toBe(true);
  const actions = summary?.parentElement?.querySelectorAll("button");
  expect(actions).toHaveLength(3);
  actions?.forEach(button => button.click());
  expect(onAction.mock.calls).toEqual(["alias", "block", "remove"].map(action => [action, "rollo"]));
  dispose();
  host.remove();
});

it("sections by a chosen tag, puts everyone else under other and hides empty sections", () => {
  const model: FriendListViewModel = {
    groups: [
      { id: "offline", heading: "offline friends", friends: [{ ...offline, tags: ["neighbors"] }] },
      { id: "online", heading: "online friends", friends: [{ ...online, tags: ["record club"] }] },
    ],
  };
  const headings = (groupBy: string) => {
    const host = document.createElement("div");
    const dispose = render(() => <FriendList model={model} groupBy={groupBy} />, host);
    const result = Array.from(host.querySelectorAll(".hx-friend-list__group"), group => `${group.querySelector("h4")?.textContent} ${group.querySelectorAll("li").length}`);
    dispose();
    return result;
  };

  expect(headings("neighbors")).toEqual(["neighbors 1", "other 1"]);
  expect(headings("swap meet")).toEqual(["other 2"]);
  expect(headings("none")).toEqual(["offline friends 1", "online friends 1"]);
});

it("shows the empty state instead of empty groups", () => {
  const host = document.createElement("div");
  const dispose = render(() => <FriendList model={{ groups: [{ id: "online", heading: "online", friends: [] }] }} />, host);

  expect(host.querySelector("ul")).toBeNull();
  expect(host.textContent).toContain("no friends yet");
  dispose();
});
