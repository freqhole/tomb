// @vitest-environment jsdom
import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { ResolveShareModal } from "./ResolveShareModal";
import { getRemoteByPeerAddr } from "../../app/services/remotes/remoteManager";
import { tryOpenApp } from "../../utils/tryOpenApp";
import { decodeShareToken } from "../../utils/permalink";
import type { Remote } from "../../app/services/storage/schemas/remote";

vi.mock("./Modal", () => ({ Modal: (props: { children: JSX.Element }) => props.children }));
vi.mock("../icons/registry", () => ({ Icon: () => null }));
vi.mock("../../utils/tryOpenApp", () => ({
  isIosUserAgent: () => false,
  tryOpenApp: vi.fn(() => vi.fn()),
}));
vi.mock("../../utils/permalink", () => ({
  DEFAULT_SHARE_WEB_HOST: "https://share.freqhole.net",
  decodeShareToken: vi.fn(() => ({ v: 1, k: "album", i: "album", t: "shared album", s: { n: "peer" } })),
}));
vi.mock("../../app/services/remotes/remoteManager", () => ({
  getRemoteByPeerAddr: vi.fn(async () => null),
  getTauriManagedRemote: vi.fn(async () => null),
}));
vi.mock("../../app/services/charnel", () => ({ getLocalNodeId: () => null, isCharnelMode: () => false }));
vi.mock("../../music/utils/routing", () => ({ getDefaultRoute: () => "/remote" }));
vi.mock("../../music/state/highlightedSong", () => ({ setHighlightedSongId: vi.fn() }));
vi.mock("../share/startSharedRadioStation", () => ({
  ensurePendingRemoteForNode: async () => {},
  startSharedRadioStation: vi.fn(),
}));

afterEach(() => { vi.clearAllMocks(); });

it("shows invalid-link error for a malformed payload", async () => {
  vi.mocked(decodeShareToken).mockImplementationOnce(() => {
    throw new Error("invalid share token");
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => <ResolveShareModal
    token="freqhole://evil/not-a-token"
    autoNavigate={false}
    onClose={vi.fn()}
    onAddRemote={vi.fn()}
  />, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("this share link lookz invalid"));
    expect(host.textContent).toContain("invalid share token");
  } finally {
    dispose();
    host.remove();
  }
});

it.each([false, true])("reopens received shares without auto-navigation (connected: %s)", async (connected) => {
  const remote: Remote = {
    remote_id: "remote", name: "connected remote", transport: "wasm", peer_addr: "peer",
    is_active: true, last_connected_at: null, created_at: 0, updated_at: 0,
    description: null, image_url: null, image_blob_id: null, version: null, last_info_check: null,
  };
  vi.mocked(getRemoteByPeerAddr).mockImplementation(async () =>
    connected ? remote : undefined
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  const close = vi.fn();
  const dispose = render(() => <ResolveShareModal
    token="saved-token"
    autoNavigate={false}
    onClose={close}
    onAddRemote={vi.fn()}
  />, host);
  try {
    await vi.waitFor(() => expect(
      Array.from(host.querySelectorAll("button")).some((button) => button.textContent?.includes("open in freqhole app"))
    ).toBe(true));
    expect(host.textContent).toContain("shared album");
    expect(close).not.toHaveBeenCalled();
  } finally {
    dispose();
    host.remove();
  }
});

it("tries the app on click and shows fallback status", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => <ResolveShareModal
    token="saved-token"
    autoNavigate={false}
    onClose={vi.fn()}
    onAddRemote={vi.fn()}
  />, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("open in freqhole app"));
    expect(tryOpenApp).not.toHaveBeenCalled();
    const button = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("open in freqhole app")
    );
    button?.click();
    expect(tryOpenApp).toHaveBeenCalledWith("freqhole://o/saved-token", expect.any(Object));
    const options = vi.mocked(tryOpenApp).mock.calls[0][1];
    options?.onFallback?.();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("couldn't open the app");
  } finally {
    dispose();
    host.remove();
  }
});

it("copies a shareable web link and shows confirmation", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => <ResolveShareModal
    token="saved-token"
    autoNavigate={false}
    onClose={vi.fn()}
    onAddRemote={vi.fn()}
  />, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("copy link"));
    const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "copy link");
    button?.click();
    await vi.waitFor(() => expect(host.textContent).toContain("copied!"));
    expect(writeText).toHaveBeenCalledWith("https://share.freqhole.net/?share=saved-token#");
  } finally {
    dispose();
    host.remove();
    Reflect.deleteProperty(navigator, "clipboard");
  }
});
