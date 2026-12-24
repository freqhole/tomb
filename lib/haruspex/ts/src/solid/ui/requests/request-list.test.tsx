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
  expect(onAction.mock.calls).toEqual(["accept", "decline", "block", "ignore"].map(action => [action, "request-1"]));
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

it("shows incoming before outgoing requests, hides handled ones behind a toggle and shows the empty state", () => {
  const [model, setModel] = createSignal<FriendRequestListViewModel>({
    pendingCount: 1,
    incoming: [incoming],
    outgoing: [{ id: "request-2", direction: "outgoing", status: "accepted", person: incoming.person }],
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <RequestList model={model()} ariaLabel="nancy's requests" />, host);
  const toggle = () => host.querySelector<HTMLButtonElement>(".hx-request-list__handled");

  expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("nancy's requests");
  expect(host.querySelector("h3")?.textContent).toContain("\u20681\u2069 pending");
  expect(Array.from(host.querySelectorAll("h4"), heading => heading.textContent)).toEqual(["incoming", "my requests"]);
  expect(host.textContent).toContain("no outgoing requests");
  expect(toggle()?.textContent).toBe("show handled (\u20681\u2069)");
  toggle()!.click();
  const outgoing = host.querySelector('[aria-label="outgoing request: \u2068sluggo\u2069"]');
  expect(outgoing?.textContent).toContain("accepted");
  expect(outgoing?.querySelector("button")).toBeNull();
  expect(toggle()?.textContent).toBe("hide handled");

  setModel({ pendingCount: 0, incoming: [], outgoing: [] });
  expect(host.querySelector("h3")?.textContent).not.toContain("pending");
  expect(host.querySelector('[role="list"]')).toBeNull();
  expect(host.textContent).toContain("no requests");
  dispose();
  host.remove();
});

it("narrows to incoming, outgoing or expired requests with a filter chip", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <RequestList model={{
    pendingCount: 1,
    incoming: [incoming],
    outgoing: [
      { id: "request-2", direction: "outgoing", status: "expired", person: incoming.person },
      { id: "request-3", direction: "outgoing", status: "pending", person: { ...incoming.person, id: "rollo", name: "rollo" } },
    ],
  }} />, host);
  const chip = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-filter-chips__chip")).find(button => button.textContent?.startsWith(name))!;
  const cards = () => Array.from(host.querySelectorAll('[aria-label^="outgoing request"], [aria-label^="incoming request"]'), card => card.getAttribute("aria-label"));

  expect(Array.from(host.querySelectorAll(".hx-filter-chips__chip"), button => button.textContent)).toEqual(["incoming1", "my requests2", "expired1"]);
  chip("incoming").click();
  expect(Array.from(host.querySelectorAll("h4"), heading => heading.textContent)).toEqual(["incoming"]);
  chip("expired").click();
  expect(host.querySelector("h4")).toBeNull();
  expect(cards()).toEqual(["outgoing request: \u2068sluggo\u2069"]);
  chip("expired").click();
  expect(cards()).toHaveLength(3);
  dispose();
  host.remove();
});

it("labels an empty inbox or outbox while the other side has requests", () => {
  const [model, setModel] = createSignal<FriendRequestListViewModel>({
    pendingCount: 0,
    incoming: [],
    outgoing: [{ id: "request-2", direction: "outgoing", status: "pending", person: incoming.person }],
  });
  const host = document.createElement("div");
  const dispose = render(() => <RequestList model={model()} />, host);

  expect(host.textContent).toContain("no incoming requests");
  expect(host.textContent).not.toContain("no outgoing requests");
  setModel({ pendingCount: 1, incoming: [incoming], outgoing: [] });
  expect(host.textContent).toContain("no outgoing requests");
  expect(host.textContent).not.toContain("no incoming requests");
  dispose();
});
