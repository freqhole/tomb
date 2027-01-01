// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import QRCode from "qrcode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { cast } from "../../../testing/peer/cast.js";
import { shareFragment } from "../../../share/codec.js";
import { stubListLayout } from "../list/test-layout.js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import { createRemotePeer } from "../../../peer/remote.js";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { memberAppRowId } from "../apps/member-app-directory.js";
import { navigate, type SocialPanelRoute } from "./route.js";
import { SocialPanel } from "./social-panel.jsx";
import { Workspace } from "./workspace.jsx";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

const snapshot = {
  key: `ed25519-v1:${"1234abcd".repeat(8)}`,
  name: "nancy",
  edges: [],
  pendingRequests: [],
  outboundRequests: [],
  online: [],
  connection: "online",
  audience: "friends",
  reachability: "friends",
  findings: [],
};

it("uses the same value for the profile clipboard and QR, with id fallback", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const [shareUrls, setShareUrls] = createSignal<readonly string[]>();
  const toDataURL = vi.spyOn(QRCode, "toDataURL").mockImplementation(async () => "data:image/png;base64,AA==");
  const writeText = vi.fn(async () => {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace peer={peer} hostShareConfig={{ shareUrls: shareUrls() }} />, host);
  try {
    await vi.waitFor(() => host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]')!.click());
    Array.from(host.querySelectorAll("button")).find(button => button.textContent === "share my profile")!.click();
    const copy = () => host.querySelector<HTMLButtonElement>(".hx-copy")!.click();
    const enlarge = () => host.querySelector<HTMLButtonElement>(".hx-peer-key__enlarge")!.click();
    await vi.waitFor(() => expect(host.querySelector(".hx-peer-key__enlarge")).not.toBeNull());
    enlarge();
    copy();
    expect(writeText).toHaveBeenLastCalledWith(snapshot.key);
    expect(toDataURL).toHaveBeenLastCalledWith(snapshot.key, expect.any(Object));
    setShareUrls(["http://insecure.test"]);
    copy();
    expect(writeText).toHaveBeenLastCalledWith(snapshot.key);
    setShareUrls(["https://hello.test"]);
    const link = `https://hello.test/#friend/${snapshot.key}`;
    await vi.waitFor(() => expect(host.querySelector(".hx-peer-key__enlarge")).not.toBeNull());
    enlarge();
    copy();
    expect(writeText).toHaveBeenLastCalledWith(link);
    expect(toDataURL).toHaveBeenLastCalledWith(link, expect.objectContaining({ width: 1024 }));
  } finally {
    dispose();
    host.remove();
    toDataURL.mockRestore();
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it.each([true, false])("prefills opened friend links without sending (controlled route: %s)", async controlled => {
  const oldUrl = location.href;
  const id = cast.sluggo.key;
  history.replaceState(null, "", `/hello#friend/${id}`);
  const call = vi.fn(({ method }) => ({ ok: true as const, value: method === "addFriend" ? { ok: true } : snapshot }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "settings" });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace peer={peer} openFriendLinks
    route={controlled ? route() : undefined} onRouteChange={controlled ? setRoute : undefined} />, host);
  const field = () => host.querySelector<HTMLInputElement>('[data-tour="friend-id"]');
  const changeHash = (hash: string) => {
    history.replaceState(null, "", `/hello${hash}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  };
  try {
    await vi.waitFor(() => expect(field()?.value).toBe(id));
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "addFriend" }));
    expect(host.querySelector<HTMLButtonElement>('[data-tour="send-friend-request"]')?.disabled).toBe(true);
    host.querySelector<HTMLButtonElement>(".hx-sheet [data-back]")!.click();
    expect(field()).toBeNull();

    for (const hash of ["#settings", "#friend/not-an-id", "#share/not-an-invite"]) {
      changeHash(hash);
      expect(location.hash).toBe(hash);
      expect(field()).toBeNull();
    }
    changeHash(`#friend/${cast.rollo.key}`);
    await vi.waitFor(() => expect(field()?.value).toBe(cast.rollo.key));
    const intro = host.querySelector<HTMLTextAreaElement>('[data-tour="friend-introduction"]')!;
    intro.value = "hello";
    intro.dispatchEvent(new Event("input", { bubbles: true }));
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "addFriend" }));
    host.querySelector<HTMLButtonElement>('[data-tour="send-friend-request"]')!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith({
      method: "addFriend", params: { to: cast.rollo.key, introduction: "hello" },
    }));
    await vi.waitFor(() => expect(field()).toBeNull());
  } finally {
    dispose();
    host.remove();
    history.replaceState(null, "", oldUrl);
  }
});

it.each([false, true])("removes a friend with also block %s and lets settings unblock them", async block => {
  const { network, peers: { nancy, sluggo } } = buildWorld(["nancy", "sluggo"]);
  const host = document.body.appendChild(document.createElement("div"));
  let dispose: (() => void) | undefined;
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === text)!;
  const unblock = () => host.querySelector<HTMLButtonElement>('button[aria-label^="unblock"]');
  try {
    expect(await sluggo.addFriend(nancy.key)).toEqual({ ok: true });
    await network.settle();
    const request = (await nancy.snapshot()).requests.incoming[0];
    expect(await nancy.respondToRequest(request.id, "accept")).toEqual({ ok: true });
    await network.settle();
    dispose = render(() => <SocialPanel peer={nancy} open chat="off" />, host);
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>(".hx-people-row--friend [data-row-trigger]");
      expect(found).not.toBeNull();
      return found!;
    });
    row.click();
    button("remove friend").click();
    const choice = (text: string) => Array.from(host.querySelectorAll<HTMLLabelElement>(".hx-friend-detail label"))
      .find(label => label.textContent?.includes(text))!.querySelector("input")!;
    expect(choice("also delete our conversation").checked).toBe(true);
    const checkbox = choice("also block");
    expect(checkbox.checked).toBe(false);
    if (block) checkbox.click();
    button("yes, remove").click();
    await vi.waitFor(() => expect(host.querySelector(".hx-people-row--friend")).toBeNull());
    host.querySelector<HTMLButtonElement>('[data-tour="tab-settings"]')!.click();
    if (block) {
      await vi.waitFor(() => expect(unblock()).not.toBeNull());
      expect(host.querySelector('[aria-label="blocked people"]')?.textContent).toContain("sluggo");
      unblock()!.click();
      await vi.waitFor(() => expect(unblock()).toBeNull());
    } else expect(unblock()).toBeNull();
    expect((await nancy.snapshot()).blocked).toEqual([]);
  } finally {
    dispose?.();
    host.remove();
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("lists two walls by authority and keeps member controls separate from app administration", async () => {
  const alice = cast.sluggo.key;
  const carol = cast.fritzi.key;
  const pending = cast.rollo.key;
  let joinedApps = [alice, carol].map(authority => ({ authority, app: "wall", joined_at: 1 }));
  let relayUse = "use";
  const call = vi.fn(({ method }: { method: string }) => {
    if (method === "access_remove_joined_app") {
      joinedApps = joinedApps.filter(row => row.authority !== alice);
      channel.emit({ type: "changed" });
      return { ok: true as const, value: { ok: true } };
    }
    if (method === "apps_set_relay_use") {
      relayUse = "off";
      channel.emit({ type: "changed" });
      return { ok: true as const, value: { ok: true } };
    }
    if (method === "listApps") return { ok: true as const, value: { ok: true, value: [
      { id: "wall", name: "wall", relayUse, relay: { key: alice, provides: true } },
      { id: "porch", name: "porch", relayUse: "use", relay: { key: pending, provides: true } },
      { id: "other", name: "registered only", relayUse: "use" },
    ] } };
    return { ok: true as const, value: { ...snapshot, access: {
      joinedApps, consent: [], appGrants: [], knocksIn: [],
      knocksOut: [{ id: "pending", status: "pending", nodeId: pending, direction: "outbound", message: "",
        scope: { kind: "resource", resourceId: "porch" }, app: "porch", createdAt: 1, decisions: [] }],
    } } };
  });
  const channel = createLoopbackChannel(call);
  const peer = createRemotePeer(channel);
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "apps" });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace peer={peer} route={route()} onRouteChange={setRoute}
    appDirectory={{ apps: [{ id: "wall", name: "host wall", access: "admin" }], onUpdate: vi.fn() }} />, host);
  const row = (authority: string) => Array.from(host.querySelectorAll(".hx-app-row"))
    .find(element => element.textContent?.includes(authority));
  try {
    const trigger = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(found).not.toBeNull();
      return found!;
    });
    trigger.click();
    await vi.waitFor(() => expect(host.querySelectorAll(".hx-app-row")).toHaveLength(4));
    expect(host.textContent).not.toContain("registered only");
    expect(row(alice)?.textContent).toContain("joined");
    expect(row(carol)?.textContent).toContain("joined");
    expect(row(pending)?.textContent).toContain("pending");

    row(pending)!.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
    expect(host.querySelector(".hx-app-detail")?.textContent).toContain("waiting for an admin");
    await vi.waitFor(() => expect(host.querySelector('.hx-app-detail [role="switch"]')).not.toBeNull());
    host.querySelector<HTMLButtonElement>(".hx-app-detail__back")!.click();

    row(alice)!.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
    const detail = host.querySelector(".hx-app-detail")!;
    expect(detail.querySelector(".hx-app-detail__edit")).toBeNull();
    expect(detail.textContent).not.toContain("holding for members");
    const toggle = await vi.waitFor(() => {
      const button = detail.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(button).not.toBeNull();
      return button!;
    });
    toggle.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith({ method: "apps_set_relay_use", params: { app: "wall", use: "off" } }));
    // the panel runs one command at a time; wait for the relay change to land before removing.
    await vi.waitFor(() => expect(host.querySelector('.hx-app-detail [role="switch"]')?.getAttribute("aria-checked")).toBe("false"));
    Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-app-detail button")).find(button => button.textContent === "remove from this device")!.click();
    await vi.waitFor(() => expect(row(alice)).toBeUndefined());
    expect(row(carol)).toBeDefined();
    expect(call).toHaveBeenCalledWith({ method: "access_remove_joined_app", params: { authority: alice, app: "wall" } });
  } finally {
    dispose();
    host.remove();
  }
});

it("requests a friend's hosted app by authority, then shows waiting and the joined app", async () => {
  const authority = cast.nancy.key;
  const wire = JSON.parse(readFileSync("../rust/fixtures/peer/snapshot.json", "utf8"));
  const friend = wire.edges.find((edge: { peer_key: string }) => edge.peer_key === cast.sluggo.key);
  let stage: "draft" | "pending" | "member" = "draft";
  let advertises = true;
  const call = vi.fn(({ method }: { method: string }) => {
    if (method === "access_knock") {
      stage = "pending";
      channel.emit({ type: "changed" });
      return { ok: true as const, value: { ok: true, value: "request" } };
    }
    if (method === "listApps") return { ok: true as const, value: { ok: true, value: [] } };
    return { ok: true as const, value: {
      ...snapshot, key: cast.sluggo.key, name: "sluggo", online: [authority], registeredApps: [],
      edges: [{ ...friend, peer_key: authority, tags: [], card: { ...friend.card, name: "nancy" } }],
      friendHostedApps: {
        [authority]: advertises ? [{ id: "wall", name: "Necropolis" }, { id: "", name: "invalid listing" }] : [],
        [cast.butch.key]: [{ id: "hidden", name: "stranger listing" }],
      },
      access: {
        consent: [], appGrants: [], knocksIn: [],
        knocksOut: stage === "pending" ? [{ id: "request", status: "pending", nodeId: authority, direction: "outbound", message: "",
          scope: { kind: "resource", resourceId: "wall" }, app: "wall", createdAt: 1, decisions: [] }] : [],
        joinedApps: stage === "member" ? [{ authority, app: "wall", role: "reader", joined_at: 1 }] : [],
      },
    } };
  });
  const channel = createLoopbackChannel(call);
  const peer = createRemotePeer(channel);
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace peer={peer} route={route()} onRouteChange={setRoute} chat="off" friendApps={() => ["participation only"]}
    appDirectory={{ apps: [], onKnock: vi.fn() }} />, host);
  const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
  const row = (name: string) => Array.from(host.querySelectorAll<HTMLElement>(".hx-app-row"))
    .find(element => element.querySelector(".hx-app-row__name")?.textContent === name);
  try {
    expect((await peer.snapshot()).friendHostedApps).toEqual({ [authority]: [{ id: "wall", name: "Necropolis" }] });
    await vi.waitFor(() => button('[data-tour="panel-trigger"]').click());
    await vi.waitFor(() => expect(host.textContent).toContain("nancy"));
    await vi.waitFor(() => button(".hx-people-row--friend [data-row-trigger]").click());
    expect(host.querySelector(".hx-friend-detail")?.textContent).not.toContain("stranger listing");
    row("participation only")!.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
    expect(host.querySelector(".hx-app-detail form")).toBeNull();
    button(".hx-app-detail__back").click();
    row("Necropolis")!.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "access_knock" }));
    const submit = button(".hx-app-detail button[type=submit]");
    expect(submit.textContent).toBe("ask for access");
    submit.click();
    await vi.waitFor(() => expect(host.querySelector(".hx-app-detail")?.textContent).toContain("waiting for an admin"));
    expect(call).toHaveBeenCalledWith({ method: "access_knock",
      params: { app: "wall", to: authority, scope: { kind: "resource", resourceId: "wall" }, message: "" } });
    stage = "member";
    channel.emit({ type: "changed" });
    await vi.waitFor(() => expect(host.querySelector(".hx-app-detail")?.textContent).toContain("you have access"));
    button(".hx-app-detail__back").click();
    expect(row("Necropolis")?.textContent).toContain("joined");
    setRoute({ tab: "apps" });
    await vi.waitFor(() => expect(row("Necropolis")?.textContent).toContain("joined"));
    row("Necropolis")!.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
    const detailRoute = route();
    expect(detailRoute.screens?.at(-1)?.id).toBe(memberAppRowId(authority, "wall"));
    stage = "draft";
    channel.emit({ type: "changed" });
    await vi.waitFor(() => expect(button(".hx-app-detail button[type=submit]")?.textContent).toBe("ask for access"));
    expect(route()).toEqual(detailRoute);
    expect(host.querySelector(".hx-app-detail [role=alert]")).toBeNull();
    expect(host.querySelector(".hx-app-detail")?.textContent).not.toContain("you have access");
    button(".hx-app-detail button[type=submit]").click();
    await vi.waitFor(() => expect(host.querySelector(".hx-app-detail")?.textContent).toContain("waiting for an admin"));
    expect(call.mock.calls.filter(([{ method }]) => method === "access_knock")).toHaveLength(2);
    expect(call).toHaveBeenCalledWith({ method: "access_knock",
      params: { app: "wall", to: authority, scope: { kind: "resource", resourceId: "wall" }, message: "" } });
    stage = "draft";
    advertises = false;
    channel.emit({ type: "changed" });
    await vi.waitFor(() => expect(host.querySelector(".hx-app-detail")?.textContent).toContain("wall"));
    expect(host.querySelector(".hx-app-detail form")).toBeNull();
    expect(route()).toEqual(detailRoute);
  } finally {
    dispose();
    host.remove();
  }
});

it.each(["local", "remote"] as const)("reviews and explicitly joins a pasted invite in the default Workspace with a %s peer", async kind => {
  const fontSize = document.documentElement.style.fontSize;
  document.documentElement.style.fontSize = "16px";
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) {
      queueMicrotask(() => {
        if (element.classList.contains("hx-workspace__frame")) {
          this.callback([{ target: element, contentRect: { width: 1000 } } as ResizeObserverEntry], this);
        }
      });
    }
    unobserve() {}
    disconnect() {}
  });
  const input = { authority: cast.sluggo.key, resource: "wall", code: "invite_secret_12345" };
  const inspect = vi.fn(async (_request: unknown) => ({ status: "available", role: "viewer", bound: false } as const));
  const redeem = vi.fn(async (_request: unknown) => ({ status: "joined", role: "viewer" } as const));
  const addFriend = vi.fn(async () => ({ ok: true as const }));
  const local = kind === "local" ? buildWorld(["nancy"]).peers.nancy : undefined;
  if (local) {
    vi.spyOn(local.invites, "inspect").mockImplementation(inspect);
    vi.spyOn(local.invites, "redeem").mockImplementation(redeem);
    vi.spyOn(local, "addFriend").mockImplementation(addFriend);
  }
  const peer = local ?? createRemotePeer(createLoopbackChannel(async ({ method, params }) => ({
    ok: true,
    value: method === "invites_inspect" ? await inspect(params) : method === "invites_redeem" ? await redeem(params)
      : method === "addFriend" ? await addFriend() : snapshot,
  })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Workspace peer={peer} />, host);
  const label = (element: Element) => element.textContent?.replace(/[\u2066-\u2069]/gu, "").trim();
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item => label(item) === text);
  try {
    const add = await vi.waitFor(() => {
      const found = host.querySelector('[data-tour="friend-actions"]');
      expect(found).not.toBeNull();
      return found!;
    });
    add.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const item = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => label(item) === "join with an invite");
      expect(found).toBeDefined();
      return found!;
    });
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const text = host.querySelector("textarea")!;
    text.value = shareFragment({ kind: "invite", nodeId: input.authority, resourceId: input.resource, code: input.code,
      title: "wall", inviter: { key: input.authority, name: "sluggo" } });
    text.dispatchEvent(new Event("input", { bubbles: true }));
    button("review invite")!.click();
    await vi.waitFor(() => expect(button("join wall")).toBeDefined());
    expect(label(host)).toContain("details from the link, not yet checked.");
    expect(inspect).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    button("join wall")!.click();
    await vi.waitFor(() => expect(label(host)).toContain("you joined wall as viewer"));
    expect(redeem).toHaveBeenCalledExactlyOnceWith(input);
    expect(addFriend).not.toHaveBeenCalled();
  } finally {
    dispose();
    host.remove();
    document.documentElement.style.fontSize = fontSize;
    await local?.close();
  }
});

it.each([undefined, false])("honors expandable=%s on a wide window", async expandable => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open expandable={expandable} />, host);
  try {
    await vi.waitFor(() => {
      expect(host.querySelector('[role="tablist"]')).not.toBeNull();
      expect(Boolean(host.querySelector('button[title="expand social panel"]'))).toBe(expandable !== false);
    });
  } finally {
    dispose();
    host.remove();
  }
});

it("reads remote group history in the same thread view without offering group sending", async () => {
  const layout = stubListLayout({ viewportHeight: 300, rowHeight: () => 48 });
  const members = ["ba987654", "aabbccdd"].map(hex => `ed25519-v1:${hex.repeat(8)}`);
  const thread = { id: "thread", members, unread: 1, createdAt: 1, lastActivityAt: 3, muted: false };
  const call = vi.fn((request: { method: string }) => ({
    ok: true as const,
    value: request.method === "chat_messages" ? {
      items: [{ id: "incoming", threadId: thread.id, author: members[0], sentAt: 3, text: "sealed history", contentType: "haruspex:chat" }],
    } : { ...snapshot, chat: [thread] },
  }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open chat="tab" route={{ tab: "conversations" }} />, host);
  try {
    const row = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-chat-conversation [data-row-trigger]");
      expect(button).not.toBeNull();
      return button!;
    });
    row.click();
    await vi.waitFor(() => expect(host.querySelector(".hx-chat-thread")?.textContent).toContain("sealed history"));
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    expect(host.textContent).toContain("group encrypting is not available yet");
    host.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(call.mock.calls.map(([request]) => request.method)).not.toContain("chat_send");
  } finally {
    dispose();
    host.remove();
    layout.restore();
  }
});

it.each([false, true])("selects a %s existing chat from the picker and returns to the list", async existing => {
  const layout = stubListLayout({ viewportHeight: 300, rowHeight: () => 48 });
  const self = { id: snapshot.key, name: "nancy", initials: "N", tone: "pink", description: "" };
  const person = { ...self, id: `ed25519-v1:${"abcd1234".repeat(8)}`, name: "sluggo" };
  const offline = { ...self, id: `ed25519-v1:${"abcd5678".repeat(8)}`, name: "fritzi" };
  const group = { id: "club", name: "record club", owner: self, members: [], pendingInvites: [] };
  const thread = { id: "thread", members: [person], unread: 0, createdAt: 1, lastActivityAt: 1 };
  const history = vi.fn(async () => ({ items: [] }));
  const peer = {
    key: self.id,
    snapshot: async () => ({
      self, connection: "online", friends: { groups: [{ id: "all", heading: "all", friends: [
        { person, presence: "online", tags: ["friends"] }, { person: offline, presence: "offline" },
      ] }] },
      chat: { threads: existing ? [thread] : [], unreadTotal: 0, sealStatus: "unavailable", sealed: [] },
      requests: { pendingCount: 0, incoming: [], outgoing: [] },
      groups: { owned: [group], memberOf: [], invites: [] },
    } as unknown as PeerSnapshot),
    subscribe: () => () => {},
    chat: { subscribe: () => () => {}, messages: () => ({ before: history }) },
  } as unknown as Peer;
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open chat="tab" route={{ tab: "conversations" }} />, host);
  try {
    const newChat = await vi.waitFor(() => {
      const button = existing ? host.querySelector<HTMLButtonElement>('[data-search-action] button')
        : host.querySelector<HTMLButtonElement>('[data-hxp="empty-state"] button');
      expect(button).not.toBeNull();
      return button!;
    });
    const originalSearch = host.querySelector<HTMLInputElement>('input[type="search"]');
    if (originalSearch) {
      originalSearch.value = "sluggo";
      originalSearch.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
    newChat.click();
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    if (existing) expect(search).toBe(originalSearch);
    await vi.waitFor(() => expect(document.activeElement).toBe(search));
    expect(search.placeholder).toBe("search friends");
    expect(search.value).toBe("");
    expect(host.querySelector(".hx-people-row--group")).toBeNull();
    expect(host.querySelector('[data-hx-pattern="pill-bar"]')).toBeNull();
    expect(host.querySelector(".hx-people-row--friend")?.textContent).toContain("fritzi");
    search.value = "missing";
    search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(host.querySelector(".hx-people-row--friend")).toBeNull();
    expect(host.textContent).toContain("no friends match");
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(existing
      ? '[data-search-action] button' : '[data-hxp="empty-state"] button')));
    if (existing) expect(originalSearch?.value).toBe("sluggo");
    (document.activeElement as HTMLButtonElement).click();
    const again = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    again.value = "slug";
    again.dispatchEvent(new InputEvent("input", { bubbles: true }));
    host.querySelector<HTMLElement>(".hx-people-row--friend")!.closest<HTMLElement>('[role="listitem"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(host.querySelector(".hx-chat-view")?.textContent).toContain("sluggo");
    if (existing) await vi.waitFor(() => expect(history).toHaveBeenCalled());
    host.querySelector<HTMLButtonElement>(".hx-chat-view [data-back]")!.click();
    expect(host.querySelector(".hx-chat-conversations")).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector(existing
      ? '[data-search-action] button' : '[data-hxp="empty-state"] button')));
  } finally {
    dispose();
    host.remove();
    layout.restore();
  }
});

it.each([false, true])("opens a friend's chat from their detail with host override %s", async hosted => {
  const self = { id: snapshot.key, name: "nancy", initials: "N", tone: "pink", description: "" };
  const person = { ...self, id: `ed25519-v1:${"abcd1234".repeat(8)}`, name: "sluggo" };
  const peer = {
    key: self.id,
    snapshot: async () => ({
      self, connection: "online", friends: { groups: [{ id: "all", heading: "all", friends: [{ person, presence: "online" }] }] },
      chat: { threads: [], unreadTotal: 0, sealStatus: "unavailable", sealed: [] },
      requests: { pendingCount: 0, incoming: [], outgoing: [] }, groups: { owned: [], memberOf: [], invites: [] },
    } as unknown as PeerSnapshot),
    subscribe: () => () => {},
    chat: { subscribe: () => () => {} },
  } as unknown as Peer;
  const onStartConversation = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open chat="tab" onStartConversation={onStartConversation}
    conversations={hosted ? <p data-host-chat>host chat</p> : undefined} />, host);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>(".hx-people-row--friend [data-row-trigger]");
      expect(found).not.toBeNull();
      return found!;
    });
    row.click();
    const action = Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-friend-detail button"))
      .find(button => button.textContent === "start conversation")!;
    action.click();
    expect(onStartConversation).toHaveBeenCalledWith(person.id);
    if (hosted) expect(host.querySelector("[data-host-chat]")?.textContent).toBe("host chat");
    else expect(host.querySelector(".hx-chat-view")?.textContent).toContain("sluggo");
  } finally {
    dispose();
    host.remove();
  }
});

it("opens the group detail instead of a fabricated inline conversation", async () => {
  const self = { id: snapshot.key, name: "nancy", initials: "N", tone: "pink", description: "" };
  const group = { id: "club", name: "record club", owner: self, members: [], pendingInvites: [] };
  const peer = {
    snapshot: async () => ({
      self, connection: "online", friends: { groups: [] },
      chat: { threads: [], unreadTotal: 0, sealStatus: "unavailable", sealed: [] },
      requests: { pendingCount: 0, incoming: [], outgoing: [] },
      groups: { owned: [group], memberOf: [], invites: [] },
    } as unknown as PeerSnapshot),
    subscribe: () => () => {},
    groups: {},
  } as unknown as Peer;
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open />, host);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>(".hx-people-row--group [data-row-trigger]");
      expect(found).not.toBeNull();
      return found!;
    });
    row.click();
    expect(host.querySelector(".hx-group-panel__detail")).not.toBeNull();
    expect(host.querySelector(".hx-chat-thread")).toBeNull();
    expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-group-panel__detail button"))
      .find(button => button.textContent === "group chats are not available yet")?.disabled).toBe(true);
  } finally {
    dispose();
    host.remove();
  }
});

it("requests a single back step without changing the controlled route", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const root = navigate({ kind: "app:club/update", id: "update" });
  const [route, setRoute] = createSignal<SocialPanelRoute>({
    tab: root.tab, screens: [...root.screens!, { screen: "app", id: "club" }],
  });
  const onRouteChange = vi.fn<(value: SocialPanelRoute) => void>();
  const dispose = render(() => <SocialPanel peer={peer} open route={route()} onRouteChange={onRouteChange}
    appDirectory={{ apps: [{ id: "club", name: "record club", access: "member" }] }} />, host);
  try {
    const detail = await vi.waitFor(() => {
      const element = host.querySelector(".hx-app-detail");
      expect(element?.textContent).toContain("record club");
      return element!;
    });
    detail.querySelector("button")!.click();
    expect(onRouteChange).toHaveBeenCalledExactlyOnceWith(root);
    expect(detail.isConnected).toBe(true);
    setRoute(onRouteChange.mock.calls[0]![0]);
    expect(detail.isConnected).toBe(false);
    expect(host.textContent).toContain("this notification is no longer available.");
  } finally {
    dispose();
    host.remove();
  }
});

it("tells someone an admin added them to an app and opens the app from the notice", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const added = { by: { id: "agnes", name: "agnes", initials: "A", tone: "teal" as const, description: "" }, at: 0 };
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "inbox" });
  const dispose = render(() => <SocialPanel peer={peer} open route={route()} onRouteChange={setRoute}
    appDirectory={{ apps: [{ id: "club", name: "record club", access: "member", added }] }} />, host);
  try {
    const notice = await vi.waitFor(() => {
      const article = Array.from(host.querySelectorAll("article"))
        .find(node => node.getAttribute("aria-label") === defaultUiTranslator("apps-added", { name: "agnes", app: "record club" }));
      expect(article, host.textContent ?? "").toBeDefined();
      return article!;
    });
    Array.from(notice.querySelectorAll("button"))
      .find(button => button.textContent === defaultUiTranslator("apps-open", { app: "record club" }))!.click();
    expect(route()).toEqual(navigate({ kind: "app", id: "club" }));
    expect(host.querySelector(".hx-app-detail")?.textContent).toContain("record club");
  } finally {
    dispose();
    host.remove();
  }
});

it("switches between host-provided tabs and the regular panel", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} extraTabs={[
    { id: "groups", label: "groups", content: <p>sample groups</p> },
    { id: "chat", label: "chat", content: <p>sample conversation</p> },
  ]} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    const select = (name: string) => {
      const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find(button => button.textContent?.trim() === name);
      if (!tab) throw new Error(`missing tab: ${name}`);
      tab.click();
    };
    select("groups");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("sample groups");
    select("chat");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("sample conversation");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).not.toContain("sample groups");
    select("friends");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).not.toContain("sample conversation");
  } finally {
    dispose();
    host.remove();
  }
});

it("hides unavailable profile text by default and shows it with the story flag", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const mount = (showUnavailable: boolean) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <UiI18nProvider translate={(key, ...args) =>
        key === "panel-not-available" ? `${key} ${JSON.stringify(args)}` : key
      }>
        <SocialPanel peer={peer} showUnavailable={showUnavailable} />
      </UiI18nProvider>
    ), host);
    return { host, dispose };
  };
  const hidden = mount(false);
  const openProfile = (host: HTMLElement) => {
    host.querySelector<HTMLButtonElement>('[data-tour="tab-settings"]')?.click();
    host.querySelector<HTMLButtonElement>('[data-tour="settings-profile"]')?.click();
  };
  try {
    const trigger = await vi.waitFor(() => {
      const button = hidden.host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });

    trigger!.click();
    await vi.waitFor(() => expect(trigger!.getAttribute("aria-expanded")).toBe("true"));
    trigger!.click();
    await vi.waitFor(() => expect(trigger!.getAttribute("aria-expanded")).toBe("false"));
    trigger!.click();
    await vi.waitFor(() => {
      const profileTab = hidden.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]');
      expect(profileTab).not.toBeNull();
    });
    openProfile(hidden.host);
    expect(hidden.host.querySelector(".hx-profile-tab")).not.toBeNull();
    await vi.waitFor(() => expect(hidden.host.textContent).not.toContain("peer.setProfile"));
  } finally {
    hidden.dispose();
    hidden.host.remove();
  }
  const visible = mount(true);
  try {
    const trigger = await vi.waitFor(() => {
      const button = visible.host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger!.click();
    await vi.waitFor(() => expect(visible.host.querySelector('[role="tab"]')).not.toBeNull());
    openProfile(visible.host);
    await vi.waitFor(() => expect(visible.host.textContent).toContain("peer.setProfile"));
  } finally {
    visible.dispose();
    visible.host.remove();
  }
});

it.each(["online", "connecting", "offline"] as const)("announces the %s connection state", async connection => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({
    ok: true,
    value: { ...snapshot, connection },
  })));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => `${key} ${JSON.stringify(args)}`}>
      <SocialPanel peer={peer} />
    </UiI18nProvider>
  ), host);

  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-label")).toContain(`panel-status-${connection}`);
    expect(trigger.querySelector(`[data-presence="${connection}"]`)).not.toBeNull();
    const controlledId = trigger.getAttribute("aria-controls");
    if (controlledId === null) throw new Error("panel trigger is missing aria-controls");

    trigger.focus();
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    expect(host.querySelector(`#${controlledId}`)).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  } finally {
    dispose();
    host.remove();
  }
});

it("stays open when picking from a flyout whose listbox a field inside the panel controls", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const overlay = document.body.appendChild(document.createElement("div"));
  overlay.dataset.hxPattern = "menu";
  overlay.innerHTML = '<ul id="picker-listbox" role="listbox"><li role="option">porch</li></ul>';
  const dispose = render(() => <SocialPanel peer={peer} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    const field = host.querySelector(".hx-social-panel")!.appendChild(document.createElement("input"));
    field.setAttribute("aria-controls", "picker-listbox");
    overlay.querySelector("li")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  } finally {
    dispose();
    host.remove();
    overlay.remove();
  }
});

it("can keep the default flyout open on outside clicks while retaining Escape", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} dismissOnClickOutside={false} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  } finally {
    dispose();
    host.remove();
  }
});

it("reports an invalid friend id instead of silently ignoring it", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}><SocialPanel peer={peer} /></UiI18nProvider>
  ), host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    host.querySelector<HTMLButtonElement>('button[data-tour="add-friend"]')!.click();
    const input = host.querySelector<HTMLInputElement>(".hx-sheet input")!;
    input.value = "not a peer id";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const intro = host.querySelector<HTMLTextAreaElement>(".hx-sheet textarea")!;
    intro.value = "hi";
    intro.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("panel-add-id-invalid");
    input.value = "another id";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});

it("explains a refused or unsaved friend request instead of the generic failure", async () => {
  let code = "refused";
  const peer = createRemotePeer(createLoopbackChannel(request => request.method === "addFriend"
    ? { ok: false, error: { code, message: "social write authorization denied" } }
    : { ok: true, value: snapshot }));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}><SocialPanel peer={peer} /></UiI18nProvider>
  ), host);
  const send = async (expected: string) => {
    const input = host.querySelector<HTMLInputElement>(".hx-sheet input")!;
    input.value = `ed25519-v1:${"5678abcd".repeat(8)}`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const intro = host.querySelector<HTMLTextAreaElement>(".hx-sheet textarea")!;
    intro.value = "hi";
    intro.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(expected));
  };
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    host.querySelector<HTMLButtonElement>('button[data-tour="add-friend"]')!.click();
    await send("friends-add-failed-refused");
    code = "failed";
    await send("friends-add-failed-saved");
  } finally {
    dispose();
    host.remove();
  }
});

it("marks peer inbox entries read without resolving their actions", async () => {
  const { network, peers: { nancy, sluggo } } = buildWorld(["nancy", "sluggo"]);
  const host = document.body.appendChild(document.createElement("div"));
  let dispose: (() => void) | undefined;
  try {
    expect(await sluggo.addFriend(nancy.key)).toEqual({ ok: true });
    await network.settle();
    dispose = render(() => <SocialPanel peer={nancy} open chat="off" route={{ tab: "inbox" }} />, host);
    const mark = () => host.querySelector<HTMLButtonElement>('[aria-label="mark all read"]');
    const button = await vi.waitFor(() => {
      expect(mark()).not.toBeNull();
      return mark()!;
    });
    button.click();
    await vi.waitFor(async () => {
      expect((await nancy.snapshot()).inbox.byKind["friend-request"]).toEqual({ unread: 0, actionable: 1 });
      expect(mark()).toBeNull();
    });
    expect(host.querySelector(".hx-request-card .hx-actions")).not.toBeNull();
  } finally {
    dispose?.();
    host.remove();
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("combines the tab badges, caps the trigger, and reacts to a config change", async () => {
  const self = {
    id: `ed25519-v1:${"1234abcd".repeat(8)}`,
    name: "nancy",
    initials: "N",
    tone: "pink" as const,
    description: "",
  };
  const peer = {
    snapshot: async () => ({
      self,
      connection: "online",
      friends: { groups: [] },
      chat: { threads: [], unreadTotal: 0, sealStatus: "unavailable", sealed: [] },
      requests: { pendingCount: 2, incoming: [], outgoing: [] },
      groups: { owned: [], memberOf: [], invites: [{ id: "one", group: { name: "sample group", owner: self } }] },
      limits: { effective: { notificationDisplay: 17 }, current: {} },
    } as unknown as PeerSnapshot),
    subscribe: () => () => {},
    groups: {},
  } as unknown as Peer;
  const host = document.body.appendChild(document.createElement("div"));
  const [chat, setChat] = createSignal<"tab" | "off" | undefined>();
  const noop = () => {};
  const dispose = render(() => <SocialPanel peer={peer} open chat={chat()} unreadMessages={100}
    shares={{ shares: [{ id: "sample", title: "sample", kind: "share", unread: true, safe: true }] }}
    security={{ devices: [], protection: { hasSecondDevice: true, hasSecurityKey: false },
      onLinkDevice: noop, onEdit: noop, onReplaceKey: noop, onRemove: noop, onLostOrStolen: noop, onAddSecurityKey: noop }} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]');
      expect(button).not.toBeNull();
      return button!;
    });
    const count = (root: Element | null) => root?.querySelector("[data-count] [aria-hidden]")?.textContent?.replace(/[\u2066-\u2069]/gu, "");
    const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-tour="tab-${id}"]`);
    const tabs = () => Array.from(host.querySelectorAll<HTMLElement>('[role="tab"]:not([hidden])'), node => node.dataset.tour);
    expect(tabs()).toEqual(["tab-friends", "tab-inbox", "tab-settings"]);
    expect(count(tab("inbox"))).toBe("4");
    expect(count(tab("settings"))).toBe("1");
    expect(count(tab("friends"))).toBe("17+");
    expect(count(trigger)).toBe("17+");

    setChat("tab");
    expect(count(tab("conversations"))).toBe("17+");
    tab("conversations")?.click();
    expect(tab("conversations")?.getAttribute("aria-selected")).toBe("true");
    setChat("off");
    expect(tab("conversations")).toBeNull();
    expect(tab("friends")?.getAttribute("aria-selected")).toBe("true");
    expect(count(tab("friends"))).toBeUndefined();
    expect(count(trigger)).toBe("5");
  } finally {
    dispose();
    host.remove();
  }
});
