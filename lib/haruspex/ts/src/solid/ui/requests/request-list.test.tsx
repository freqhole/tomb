// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { FriendRequestListViewModel, IncomingFriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { RequestCard } from "./request-card.jsx";
import { RequestList } from "./request-list.jsx";

const incoming: IncomingFriendRequestView = {
  id: "request-1",
  direction: "incoming",
  status: "pending",
  person: { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" },
  introduction: "fritzi suggested we connect.",
  mutualFriends: ["fritzi", "rollo"],
};

it("renders incoming request context and forwards each action with the request id", () => {
  const onAction = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <RequestCard request={incoming} onAction={onAction} />, host);

  expect(host.querySelector("blockquote")?.textContent).toBe(incoming.introduction);
  expect(host.textContent).toContain("mutual friends: \u2068fritzi, rollo\u2069");
  host.querySelectorAll("button").forEach(button => button.click());
  expect(onAction.mock.calls).toEqual(["block", "decline", "ignore", "accept"].map(action => [action, "request-1"]));
  expect(host.querySelector(".hx-status")?.textContent).toBe("pending");
  dispose();
  host.remove();
});

it("disables incoming actions without a callback and does not show them on completed requests", () => {
  const [request, setRequest] = createSignal(incoming);
  const host = document.createElement("div");
  const dispose = render(() => <RequestCard request={request()} />, host);

  expect(host.querySelectorAll("button:disabled")).toHaveLength(4);
  setRequest({ ...incoming, status: "ignored" });
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector(".hx-status")?.textContent).toBe("ignored");
  dispose();
});

it("merges requests newest first, hides resolved ones behind a pill and shows the empty state", () => {
  const [model, setModel] = createSignal<FriendRequestListViewModel>({
    pendingCount: 1,
    incoming: [{ ...incoming, receivedAt: 1 }],
    outgoing: [
      { id: "request-2", direction: "outgoing", status: "accepted", person: incoming.person, sentAt: 3 },
      { id: "request-3", direction: "outgoing", status: "pending", person: { ...incoming.person, id: "rollo", name: "rollo" }, sentAt: 2 },
    ],
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <RequestList model={model()} ariaLabel="nancy's requests" />, host);
  const pill = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip")).find(button => button.textContent?.startsWith(name))!;
  const cards = () => Array.from(host.querySelectorAll("article"), card => card.getAttribute("aria-label"));

  expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("nancy's requests");
  expect(host.querySelector("h3")?.textContent).toContain("\u20681\u2069 pending");
  expect(host.querySelector("h4")).toBeNull();
  expect(Array.from(host.querySelectorAll(".hx-filter-chips__chip"), button => button.textContent)).toEqual(["incoming1", "sent1", "resolved1"]);
  expect(cards()).toEqual(["outgoing request: \u2068rollo\u2069", "incoming request: \u2068sluggo\u2069"]);
  pill("resolved").click();
  expect(pill("resolved").getAttribute("aria-pressed")).toBe("true");
  expect(cards()[0]).toBe("outgoing request: \u2068sluggo\u2069");
  pill("incoming").click();
  expect(cards()).toEqual(["incoming request: \u2068sluggo\u2069"]);
  pill("resolved").click();
  setModel(current => ({ ...current, pendingCount: 0, incoming: [{ ...incoming, status: "accepted" }] }));
  expect(host.textContent).toContain("no requests");
  expect(host.textContent).not.toContain("nothing matches this filter");
  pill("resolved").click();
  expect(host.querySelector("article")?.textContent).toContain("accepted");

  setModel({ pendingCount: 0, incoming: [], outgoing: [] });
  expect(host.querySelector("h3")?.textContent).not.toContain("pending");
  expect(host.querySelector('[role="list"]')).toBeNull();
  expect(host.textContent).toContain("no requests");
  dispose();
  host.remove();
});

it("mixes host entries into the list with their own pill", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <RequestList model={{ pendingCount: 1, incoming: [{ ...incoming, receivedAt: 1 }], outgoing: [] }}
    extras={[{ kind: "shares", label: "shares", entries: [{ id: "share-1", at: 2, render: () => <p class="share">a mix</p> }] }]} />, host);
  const pill = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip")).find(button => button.textContent?.startsWith(name))!;

  expect(host.querySelector('[role="listitem"]')?.textContent).toBe("a mix");
  pill("shares").click();
  expect(host.querySelector("article")).toBeNull();
  expect(host.querySelector(".share")).not.toBeNull();
  dispose();
  host.remove();
});

it("adds app pills only for apps that have entries", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const entry = (id: string, app?: string) => ({ id, at: 2, app, render: () => <p class="entry">{id}</p> });
  const dispose = render(() => <RequestList model={{ pendingCount: 1, incoming: [{ ...incoming, receivedAt: 1 }], outgoing: [] }}
    extras={[
      { kind: "shares", label: "shares", entries: [entry("tape", "freqhole"), entry("note")] },
      { kind: "access", label: "access", entries: [entry("knock", "freqhole"), entry("thread", "skein")] },
    ]} />, host);
  const groups = () => Array.from(host.querySelectorAll('[role="group"]'), group =>
    Array.from(group.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip"), chip => chip.textContent));
  const shown = () => Array.from(host.querySelectorAll(".entry"), node => node.textContent).sort();

  expect(groups()).toEqual([["incoming1", "shares2", "access2", "freqhole2", "skein1"]]);
  Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip")).find(chip => chip.textContent === "freqhole2")!.click();
  expect(shown()).toEqual(["knock", "tape"]);
  expect(host.querySelector("article")).toBeNull();
  dispose();
  host.remove();
});
