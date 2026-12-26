// @vitest-environment jsdom
import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AddPeerFlowDeps, PendingRemote, PeerServerInfo } from "@freqhole/haruspex/flows";
import { RegistrationAttemptError } from "@freqhole/haruspex/webauthn";
import { AddRemoteModal } from "./AddRemoteModal";

const fixture = vi.hoisted(() => {
  const info: PeerServerInfo = { name: "hub", version: "1", requires_auth: true };
  const pending: PendingRemote[] = [];
  const timers: Array<() => void> = [];
  const deps: AddPeerFlowDeps = {
    getAllRemotes: async () => [],
    getAllPendingRemotes: async () => [...pending],
    getPendingRemoteByPeerAddr: async () => null,
    createPendingRemote: async (record) => ({ ...record, id: "pending" }),
    updatePendingRemote: async () => {},
    deletePendingRemote: async (id) => {
      const index = pending.findIndex((row) => row.id === id);
      if (index !== -1) pending.splice(index, 1);
    },
    deletePendingRemoteByPeerAddr: async () => {},
    createRemote: vi.fn<AddPeerFlowDeps["createRemote"]>(async (input) => ({
      ...input, remote_id: "saved", name: "hub",
    })),
    getServerInfo: vi.fn(async () => info),
    whoami: async () => false,
    sendKnock: vi.fn(async () => {}),
    checkKnockStatus: async () => "pending",
    authenticateHttp: vi.fn(async () => {}),
    redeemInvite: async () => {},
    registerWithPasskey: async () => {},
    loginWithPasskey: async () => {},
    transportFor: () => "http",
    scheduleTimer: (_id, _ms, fire) => {
      timers.push(fire);
      return () => {};
    },
  };
  return { deps, info, pending, timers };
});

vi.mock("../../app/services/remotes/addPeerFlowAdapter", () => ({ addPeerFlowDeps: fixture.deps }));
vi.mock("../../app/api/client", () => ({
  isCharnelAvailable: () => false,
  getLocalNodeId: () => null,
  getLocalNodeIdAsync: async () => null,
}));
vi.mock("../../app/services/remotes/remoteManager", () => ({
  getAllRemotes: async () => [],
  getRemoteByPeerAddr: async () => undefined,
  createRemote: vi.fn(),
  updateRemote: vi.fn(),
}));
vi.mock("../../app/services/remotes/authService", () => ({
  getServerInfo: async () => ({ success: false }),
  isWebAuthnAvailable: () => false,
}));
vi.mock("../../app/services/storage/db", () => ({
  getPendingRemoteByPeerAddr: async () => undefined,
  deletePendingRemoteByPeerAddr: async () => {},
}));
vi.mock("../../music/data/currentState", () => ({ getCurrentUser: () => null }));
vi.mock("../../app/services/players/playerPairingClient", () => ({
  pairWithPlayer: vi.fn(),
  queryPlayerPresence: vi.fn(),
  describePairError: vi.fn(),
}));
vi.mock("../../app/services/players/selectPlaybackTarget", () => ({
  selectPlayerPlaybackTarget: vi.fn(),
}));
vi.mock("../../app/services/remotes/remoteHealth", () => ({ refreshPlayerStatus: vi.fn() }));
vi.mock("../../app/api/adminClient", () => ({
  adminLocalRawDispatch: vi.fn(),
  getLocalAdminClient: vi.fn(),
}));
vi.mock("../../cenotaph/adapters/trustStoreAdapter", () => ({ spumeTrustStore: {} }));
vi.mock("../overlays/visualViewport", () => ({ useVisualViewportStyle: () => () => ({}) }));
vi.mock("../../music/services/storage/blobResolver", () => ({ resolveBlobUrl: vi.fn() }));
vi.mock("../../music/hooks/modals", () => ({ pushModal: vi.fn(), popModal: vi.fn() }));
vi.mock("../inputs/QrScanner", () => ({ QrScanner: () => null }));
vi.mock("../media/MediaImage", () => ({ MediaImage: () => null }));
vi.mock("../../app/services/remotes/nearbyPeers", () => ({
  subscribeNearbyPeers: async () => () => {},
  peekNearbyPeerDetails: vi.fn(),
  releaseNearbyPeerDetails: vi.fn(),
  clearNearbyPeerDetails: vi.fn(),
}));

let cleanup: (() => void) | undefined;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  fixture.pending.length = 0;
  fixture.timers.length = 0;
  vi.mocked(fixture.deps.getServerInfo).mockResolvedValue(fixture.info);
  vi.mocked(fixture.deps.authenticateHttp).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup?.();
  host?.remove();
});

function mount() {
  const onClose = vi.fn();
  const onSuccess = vi.fn();
  const [open, setOpen] = createSignal(true);
  host = document.createElement("div");
  document.body.appendChild(host);
  cleanup = render(
    () => (
      <Show when={open()}>
        <AddRemoteModal
          isOpen
          onClose={() => {
            onClose();
            setOpen(false);
          }}
          onSuccess={onSuccess}
        />
      </Show>
    ),
    host
  );
  return { onClose, onSuccess };
}
function input(selector: string, value: string) {
  const field = host.querySelector<HTMLInputElement>(selector);
  if (!field) throw new Error(`missing input: ${selector}`);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return field;
}
function button(text: string) {
  const result = [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text
  );
  if (!result) throw new Error(`missing button: ${text}`);
  return result;
}
function connect() {
  input("#remote-url", "https://hub.example");
  button("test connection").click();
}

it("shows a pending probe immediately and permits closing without accepting its late result", async () => {
  let finish!: (info: PeerServerInfo) => void;
  vi.mocked(fixture.deps.getServerInfo).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const { onClose, onSuccess } = mount();
  connect();
  await vi.waitFor(() => expect(fixture.deps.getServerInfo).toHaveBeenCalledOnce());
  expect(host.querySelector("#remote-url")).toBeNull();
  const close = host.querySelector<HTMLButtonElement>('button[aria-label="close"]');
  expect(close?.disabled).toBe(false);
  close?.click();
  finish(fixture.info);
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(host.textContent).toBe("");
  expect(onSuccess).not.toHaveBeenCalled();
  expect(fixture.deps.createRemote).not.toHaveBeenCalled();
});

it("keeps the submitted address and error when editing after a failed probe", async () => {
  vi.mocked(fixture.deps.getServerInfo).mockRejectedValue(new Error("offline"));
  mount();
  connect();
  await vi.waitFor(() => expect(host.textContent).toContain("connection failed: offline"));
  expect(host.querySelector<HTMLInputElement>("#remote-url")?.value).toBe("https://hub.example");
  input("#remote-url", "https://another.example");
  expect(host.textContent).toContain("connection failed: offline");
});

it("updates auth recovery in the same step, retains drafts and completes once before unmounting", async () => {
  const retryRegistration = vi.fn(async () => ({ success: true }));
  vi.mocked(fixture.deps.authenticateHttp).mockRejectedValueOnce(
    new RegistrationAttemptError({
      error: "account write failed",
      registrationRecovery: true,
      retryRegistration,
    })
  );
  const { onClose, onSuccess } = mount();
  connect();
  await vi.waitFor(() =>
    expect(host.querySelector('input[placeholder="enter your username"]')).not.toBeNull()
  );
  expect(host.textContent).toContain("version");
  expect(host.textContent).not.toContain("P2P • version");
  input('input[placeholder="enter your username"]', "alice");
  button("create one").click();
  input('input[placeholder="enter your invite code"]', "join");
  button("create account").click();
  await vi.waitFor(() => expect(button("retry registration").disabled).toBe(false));
  expect(host.textContent).toContain("account write failed");
  expect(
    host.querySelector<HTMLInputElement>('input[placeholder="enter your username"]')?.value
  ).toBe("alice");
  button("retry registration").click();
  await vi.waitFor(() => expect(fixture.timers).toHaveLength(1));
  fixture.timers[0]();
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onSuccess).toHaveBeenCalledOnce();
  expect(retryRegistration).toHaveBeenCalledOnce();
});

it("loads pending connections reactively, preserves typed input and removes the selected record", async () => {
  fixture.pending.push({
    id: "pending",
    peer_addr: "https://pending.example",
    transport: "http",
    stage: "connected",
    server_name: "pending hub",
    server_description: null,
    server_version: "1",
    server_image_data: null,
    server_image_type: null,
    knock_username: null,
    knock_message: null,
    error_message: null,
  });
  mount();
  await vi.waitFor(() =>
    expect(host.querySelector('button[title="continue setup"]')).not.toBeNull()
  );
  const select = host.querySelector<HTMLButtonElement>("section button:not([title])");
  const address = input("#remote-url", "https://typed.example");
  select?.click();
  expect(address.value).toBe("https://typed.example");
  input("#remote-url", "");
  select?.click();
  expect(address.value).toBe("https://pending.example");
  host.querySelector<HTMLButtonElement>('button[title="remove"]')?.click();
  await vi.waitFor(() => expect(host.querySelector('button[title="remove"]')).toBeNull());
  expect(address.value).toBe("https://pending.example");
});

it("preserves a typed draft when a pending connection retry fails", async () => {
  fixture.pending.push({
    id: "pending",
    peer_addr: "https://pending.example",
    transport: "http",
    stage: "connected",
    server_name: "pending hub",
    server_description: null,
    server_version: "1",
    server_image_data: null,
    server_image_type: null,
    knock_username: null,
    knock_message: null,
    error_message: null,
  });
  vi.mocked(fixture.deps.getServerInfo).mockRejectedValue(new Error("offline"));
  mount();
  await vi.waitFor(() =>
    expect(host.querySelector('button[title="continue setup"]')).not.toBeNull()
  );
  input("#remote-url", "https://draft.example");
  host.querySelector<HTMLButtonElement>('button[title="continue setup"]')?.click();
  await vi.waitFor(() => expect(host.textContent).toContain("connection failed: offline"));
  expect(host.querySelector<HTMLInputElement>("#remote-url")?.value).toBe("https://draft.example");
  expect(fixture.deps.getServerInfo).toHaveBeenCalledWith({
    type: "http",
    url: "https://pending.example",
  });
});

it("submits a knock from the shared fields with the selected peer", async () => {
  const peer = "a".repeat(64);
  vi.mocked(fixture.deps.getServerInfo).mockResolvedValue({
    ...fixture.info, knocking_enabled: true,
  });
  mount();
  input("#remote-url", peer);
  button("test connection").click();
  await vi.waitFor(() => expect(host.querySelector("#knock-username")).not.toBeNull());
  expect(host.textContent).toContain("P2P • version");
  input("#knock-username", " alice ");
  const message = host.querySelector<HTMLTextAreaElement>("#knock-message")!;
  message.value = "   ";
  button("request access").click();
  expect(fixture.deps.sendKnock).not.toHaveBeenCalled();
  message.value = " hello ";
  message.dispatchEvent(new Event("input", { bubbles: true }));
  button("request access").click();
  await vi.waitFor(() =>
    expect(fixture.deps.sendKnock).toHaveBeenCalledWith(peer, "alice", "hello")
  );
});
