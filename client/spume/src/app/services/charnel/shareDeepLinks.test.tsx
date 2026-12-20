// @vitest-environment jsdom

import { createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { ResolveShareModal } from "../../../components/modals/ResolveShareModal";
import { encodeShareToken } from "../../../utils/permalink";
import { startShareDeepLinks } from "./shareDeepLinks";

const platform = vi.hoisted(() => ({
  listen: vi.fn(),
  invoke: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({ listen: platform.listen }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: platform.invoke }));
vi.mock("../../../components/modals/Modal", () => ({
  Modal: (props: { children: JSX.Element }) => <>{props.children}</>,
}));
vi.mock("../../../components/icons/registry", () => ({ Icon: () => null }));
vi.mock("../../services/remotes/remoteManager", () => ({
  getRemoteByPeerAddr: vi.fn(async () => null),
  getTauriManagedRemote: vi.fn(async () => null),
}));
vi.mock("../../services/charnel", () => ({
  getLocalNodeId: () => null,
  isCharnelMode: () => true,
}));
vi.mock("../../../music/utils/routing", () => ({ getDefaultRoute: () => "/remote" }));
vi.mock("../../../music/state/highlightedSong", () => ({ setHighlightedSongId: vi.fn() }));
vi.mock("../../../components/share/startSharedRadioStation", () => ({
  ensurePendingRemoteForNode: vi.fn(async () => {}),
  startSharedRadioStation: vi.fn(),
}));

const token = encodeShareToken({
  v: 1,
  s: { n: "a".repeat(64) },
  k: "album",
  i: "album-1",
  t: "shared album",
});

afterEach(() => {
  vi.clearAllMocks();
});

function mount(pending: Promise<string[]>) {
  let emit: ((payload: unknown) => void) | undefined;
  platform.listen.mockImplementation(async (_name, callback) => {
    emit = (payload) => callback({ payload });
    return platform.unlisten;
  });
  platform.invoke.mockImplementation(() => pending);
  const record = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  let stop = () => {};
  const dispose = render(() => {
    const [current, setCurrent] = createSignal<string | null>(null);
    stop = startShareDeepLinks({ open: setCurrent, record });
    return <ResolveShareModal token={current()} onClose={() => setCurrent(null)} onAddRemote={vi.fn()} />;
  }, host);
  return {
    host,
    record,
    emit: (url: string) => emit?.({ type: "share-link-received", data: { url } }),
    cleanup: () => { stop(); dispose(); host.remove(); },
  };
}

it("drains a cold-start link through the platform command into the resolver", async () => {
  const app = mount(Promise.resolve([`freqhole://share/${token}?source=legacy`]));
  try {
    await vi.waitFor(() => expect(app.host.textContent).toContain("shared album"));
    expect(platform.listen).toHaveBeenCalledWith("freqhole:event", expect.any(Function));
    expect(platform.invoke).toHaveBeenCalledWith("take_pending_deep_links");
    expect(app.record).toHaveBeenCalledExactlyOnceWith(token);
  } finally {
    app.cleanup();
  }
  expect(platform.unlisten).toHaveBeenCalledOnce();
});

it("accepts a legacy padded token with a fragment", async () => {
  const padded = token.padEnd(Math.ceil(token.length / 4) * 4, "=");
  const app = mount(Promise.resolve([`freqhole://o/${padded}#legacy`]));
  try {
    await vi.waitFor(() => expect(app.host.textContent).toContain("shared album"));
    expect(app.record).toHaveBeenCalledExactlyOnceWith(padded);
  } finally {
    app.cleanup();
  }
});

it("handles an already-running event and explicitly rejects an invalid link", async () => {
  const app = mount(Promise.resolve([]));
  try {
    await vi.waitFor(() => expect(platform.invoke).toHaveBeenCalled());
    app.emit("freqhole://evil/#share/not-trusted");
    await vi.waitFor(() => expect(app.host.textContent).toContain("this share link lookz invalid"));
    expect(app.record).not.toHaveBeenCalled();
    app.emit(`freqhole://o/${token}#legacy`);
    await vi.waitFor(() => expect(app.host.textContent).toContain("shared album"));
    expect(app.record).toHaveBeenCalledExactlyOnceWith(token);
  } finally {
    app.cleanup();
  }
});

it("reports malformed cold-start links without recording them", async () => {
  const app = mount(Promise.resolve(["freqhole://o/invalid/extra"]));
  try {
    await vi.waitFor(() => expect(app.host.textContent).toContain("this share link lookz invalid"));
    expect(app.record).not.toHaveBeenCalled();
  } finally {
    app.cleanup();
  }
});

it("reports an invalid token on the running event without recording it", async () => {
  const app = mount(Promise.resolve([]));
  try {
    await vi.waitFor(() => expect(platform.invoke).toHaveBeenCalled());
    app.emit("freqhole://o/not-a-share-token");
    await vi.waitFor(() => expect(app.host.textContent).toContain("this share link lookz invalid"));
    expect(app.record).not.toHaveBeenCalled();
  } finally {
    app.cleanup();
  }
});

it("handles a link arriving while the pending queue is draining only once", async () => {
  let resolve!: (urls: string[]) => void;
  const pending = new Promise<string[]>((done) => { resolve = done; });
  const app = mount(pending);
  const url = `freqhole://o/${token}`;
  try {
    await vi.waitFor(() => expect(platform.invoke).toHaveBeenCalled());
    app.emit(url);
    resolve([url]);
    await vi.waitFor(() => expect(app.host.textContent).toContain("shared album"));
    expect(app.record).toHaveBeenCalledExactlyOnceWith(token);
  } finally {
    app.cleanup();
  }
});

it("handles a buffered live link even when it appears later in the pending queue", async () => {
  let resolve!: (urls: string[]) => void;
  const pending = new Promise<string[]>((done) => { resolve = done; });
  const app = mount(pending);
  const second = encodeShareToken({
    v: 1,
    s: { n: "b".repeat(64) },
    k: "album",
    i: "album-2",
    t: "second album",
  });
  const third = encodeShareToken({
    v: 1,
    s: { n: "c".repeat(64) },
    k: "album",
    i: "album-3",
    t: "third album",
  });
  try {
    await vi.waitFor(() => expect(platform.invoke).toHaveBeenCalled());
    app.emit(`freqhole://o/${second}`);
    resolve([`freqhole://o/${token}`, `freqhole://o/${second}`, `freqhole://o/${third}`]);
    await vi.waitFor(() => expect(app.host.textContent).toContain("second album"));
    expect(app.record.mock.calls).toEqual([[token], [second]]);
  } finally {
    app.cleanup();
  }
});

it("unsubscribes without draining if the view unmounts while subscribing", async () => {
  let resolve!: (stop: () => void) => void;
  const subscription = new Promise<() => void>((done) => { resolve = done; });
  platform.listen.mockReturnValue(subscription);
  const stop = startShareDeepLinks({ open: vi.fn(), record: vi.fn() });
  await vi.waitFor(() => expect(platform.listen).toHaveBeenCalled());
  stop();
  resolve(platform.unlisten);
  await vi.waitFor(() => expect(platform.unlisten).toHaveBeenCalledOnce());
  expect(platform.invoke).not.toHaveBeenCalled();
});
