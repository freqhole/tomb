// link device view
//
// handles the ?link=<base64> flow for linking an external device (e.g. tauri/charnel app)
// to a freqhole account via passkey authentication in the browser.
//
// the charnel app generates a url like:
//   https://spume.freqhole.net/?link=<base64(json)>
//
// the base64 payload contains:
//   { peer_addr: string, name: string, description: string | null, link_node_id?: string }
//
// flow:
//   1. on mount: try whoami over p2p. if already authenticated, skip passkey and go straight
//      to link_node (stage = "already-authed" then "linking" then "success").
//   2. otherwise: show passkey login/register form. username is optional for login -
//      omitting it triggers the discoverable-credential flow (no typing required).
//   3. on success: if payload.link_node_id present, call link_node for the external device too.
//   4. show success; the charnel app polls whoami until it sees itself.

import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { createLinkDeviceFlow } from "@freqhole/haruspex/flows";
import { parsePeerKey } from "@freqhole/haruspex/identity";
import { decodeLinkPayload, parsePeerAddress } from "@freqhole/haruspex/share";
import {
  registerWithWebauthnP2P,
  loginWithWebauthnP2P,
} from "../../app/services/remotes/authService";
import { getClientForRemote, getLocalNodeId } from "../../app/api/client";
import { debug } from "../../utils/logger";
import { truncateMiddle } from "../../utils/truncate";
import { MediaImage } from "../../components/media/MediaImage";
import { extractNodeIdStrict } from "../../app/services/remotes/peerAddr";

export function LinkDeviceView() {
  const raw = new URLSearchParams(window.location.search).get("link") ?? "";
  const payload = decodeLinkPayload(raw);
  const [username, setUsername] = createSignal("");
  const [inviteCode, setInviteCode] = createSignal("");
  const [serverImageUrl, setServerImageUrl] = createSignal<string | null>(null);

  const peerAddr = () => {
    if (!payload) throw new Error("invalid or missing link payload");
    if (payload.peer_addr.trim().startsWith("{")) {
      if (!extractNodeIdStrict(payload.peer_addr)) throw new Error("link address is not an iroh endpoint");
      const target = parsePeerAddress(payload.peer_addr);
      if (target?.type !== "p2p") throw new Error("invalid link address");
      return target.peerAddr;
    }
    const nodeId = extractNodeIdStrict(payload.peer_addr);
    if (!nodeId && parsePeerKey(payload.peer_addr).ok) throw new Error("link address is not an iroh node id");
    return nodeId ?? payload.peer_addr;
  };
  const remoteClient = () =>
    getClientForRemote({ transport: "wasm" as const, peer_addr: peerAddr() });
  const flow = createLinkDeviceFlow(
    {
      whoami: async () => {
        try {
          const result = await (await remoteClient()).auth.whoami();
          debug("link-device", "whoami result:", result);
          return result.success;
        } catch (error) {
          debug("link-device", "whoami check failed, showing form:", error);
          throw error;
        }
      },
      linkNode: async (nodeId) => {
        const irohId = extractNodeIdStrict(nodeId);
        if (!irohId) throw new Error("link node id is not an iroh node id");
        const result = await (await remoteClient()).auth.linkNode({ node_id: irohId });
        if (!result.success) throw new Error(result.error.message);
        debug("link-device", "linked external node_id:", nodeId);
      },
      login: (name) => loginWithWebauthnP2P(peerAddr(), name),
      register: (name, code) => registerWithWebauthnP2P(peerAddr(), name, code),
      localNodeId: getLocalNodeId,
    },
    {
      linkNodeId: payload?.link_node_id,
      initialStage: payload ? "checking" : "error",
    },
  );
  const [flowState, setFlowState] = createSignal(flow.state());
  const unsubscribe = flow.subscribe(setFlowState);

  onCleanup(() => {
    const url = serverImageUrl();
    if (url) URL.revokeObjectURL(url);
    unsubscribe();
  });

  onMount(() => {
    if (!payload) return;
    void flow.checkExistingAuth();
    void loadServerImage();
  });

  async function loadServerImage(): Promise<void> {
    try {
      const client = await remoteClient();
      const blobData = await client.transport.fetchHelloImage?.();
      if (blobData?.data && blobData.data.length > 0) {
        const blob = new Blob([new Uint8Array(blobData.data)], { type: blobData.contentType });
        setServerImageUrl(URL.createObjectURL(blob));
      }
    } catch (error) {
      debug("link-device", "server image fetch failed (non-fatal):", error);
    }
  }

  return (
    <div class="min-h-screen bg-[var(--color-bg-primary)] flex items-center justify-center p-4">
      <div class="w-full max-w-sm space-y-6">
        {/* header */}
        <div class="text-center">
          <h1 class="text-xl font-semibold text-[var(--color-text-primary)]">link device</h1>
          <p class="text-sm text-[var(--color-text-muted)] mt-1">
            sign in to link this browser session
          </p>
        </div>

        {/* invalid link */}
        <Show when={!payload}>
          <div class="p-4 bg-[var(--color-status-error)]/10 border border-[var(--color-status-error)] rounded-lg text-center">
            <p class="text-sm text-[var(--color-status-error)]">invalid or missing link payload</p>
            <p class="text-xs text-[var(--color-text-muted)] mt-1">
              use the link generated from your freqhole app
            </p>
          </div>
        </Show>

        {/* remote context */}
        <Show when={payload}>
          <div class="p-4 bg-[var(--color-bg-secondary)] border border-[var(--color-border-default)] rounded-lg">
            <div class="flex items-start gap-3">
              <MediaImage
                imageUrl={serverImageUrl()}
                alt={payload!.name}
                class="w-12 h-12 rounded object-cover flex-shrink-0"
              />
              <div class="flex-1 min-w-0">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">{payload!.name}</p>
                <Show when={payload!.description}>
                  <p class="text-xs text-[var(--color-text-secondary)] mt-0.5">
                    {payload!.description}
                  </p>
                </Show>
                <p class="text-xs text-[var(--color-text-muted)] mt-1 font-mono">
                  {truncateMiddle(payload!.peer_addr, 20)}
                </p>
                <Show when={payload!.link_node_id}>
                  <p class="text-xs text-[var(--color-text-muted)] mt-0.5">
                    device:{" "}
                    <span class="font-mono">{truncateMiddle(payload!.link_node_id!, 20)}</span>
                  </p>
                </Show>
              </div>
            </div>
          </div>
        </Show>

        {/* checking / busy / linking */}
        <Show
          when={
            flowState().stage === "checking" ||
            flowState().stage === "busy" ||
            flowState().stage === "linking"
          }
        >
          <div class="flex flex-col items-center gap-3 py-8">
            <div class="animate-spin rounded-full h-8 w-8 border-2 border-[var(--color-accent-500)] border-t-transparent" />
            <p class="text-sm text-[var(--color-text-secondary)]">{flowState().busyLabel}</p>
          </div>
        </Show>

        {/* form */}
        <Show when={payload && flowState().stage === "form"}>
          <div class="space-y-4">
            {/* mode toggle */}
            <div class="flex rounded-lg border border-[var(--color-border-default)] overflow-hidden">
              <button
                type="button"
                class="flex-1 py-2 text-sm font-medium transition-colors"
                classList={{
                  "bg-[var(--color-accent-500)]/20 text-[var(--color-accent-primary)] font-semibold":
                    flowState().mode === "login",
                  "bg-transparent text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)]":
                    flowState().mode !== "login",
                }}
                aria-pressed={flowState().mode === "login"}
                onClick={() => flow.setMode("login")}
              >
                sign in with passkey
              </button>
              <button
                type="button"
                class="flex-1 py-2 text-sm font-medium transition-colors border-l border-[var(--color-border-default)]"
                classList={{
                  "bg-[var(--color-accent-500)]/20 text-[var(--color-accent-primary)] font-semibold":
                    flowState().mode === "register",
                  "bg-transparent text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)]":
                    flowState().mode !== "register",
                }}
                aria-pressed={flowState().mode === "register"}
                onClick={() => flow.setMode("register")}
              >
                register new passkey
              </button>
            </div>

            <Show when={flowState().errorMsg}>
              <p class="text-sm text-[var(--color-status-error)]">{flowState().errorMsg}</p>
            </Show>

            <div>
              <label class="block text-xs font-medium text-[var(--color-text-primary)] mb-1">
                username
                {flowState().mode === "login" && (
                  <span class="text-[var(--color-text-muted)] font-normal ml-1">
                    (optional - leave blank to use device passkey)
                  </span>
                )}
              </label>
              <input
                type="text"
                value={username()}
                onInput={(e) => setUsername(e.currentTarget.value)}
                placeholder={
                  flowState().mode === "login"
                    ? "username (optional)"
                    : "your username on this server"
                }
                class="w-full px-3 py-2 bg-[var(--color-bg-secondary)] border border-[var(--color-border-default)] rounded-lg text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent-primary)]"
              />
            </div>

            <Show when={flowState().mode === "register"}>
              <div>
                <label class="block text-xs font-medium text-[var(--color-text-primary)] mb-1">
                  invite code
                </label>
                <input
                  type="text"
                  value={inviteCode()}
                  onInput={(e) => setInviteCode(e.currentTarget.value)}
                  placeholder="account-link code from the server admin"
                  class="w-full px-3 py-2 bg-[var(--color-bg-secondary)] border border-[var(--color-border-default)] rounded-lg text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent-primary)]"
                />
              </div>
            </Show>

            <button
              class="w-full py-2.5 text-sm font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors"
              onClick={() => void flow.submit(username(), inviteCode())}
            >
              {flowState().mode === "register" ? "register passkey & link" : "sign in & link"}
            </button>
          </div>
        </Show>

        {/* success */}
        <Show when={flowState().stage === "success"}>
          <div class="p-6 bg-[var(--color-status-success)]/10 border border-[var(--color-status-success)] rounded-lg text-center space-y-2">
            <p class="text-lg font-semibold text-[var(--color-status-success)]">linked!</p>
            <p class="text-sm text-[var(--color-text-secondary)]">
              this browser session is now linked to your account on{" "}
              <span class="font-medium">{payload!.name}</span>.
            </p>
            <Show when={flowState().linkedNodeId}>
              <p class="text-xs text-[var(--color-text-muted)]">
                device{" "}
                <span class="font-mono">{truncateMiddle(flowState().linkedNodeId!, 20)}</span> was also
                linked. you can close this tab - your app should now have access.
              </p>
            </Show>
            <Show when={!flowState().linkedNodeId}>
              <p class="text-xs text-[var(--color-text-muted)]">
                your browser node id{" "}
                <Show when={flowState().localNodeId}>
                  {(id) => <span class="font-mono">{truncateMiddle(id(), 20)}</span>}
                </Show>{" "}
                has been linked. you can close this tab.
              </p>
            </Show>
          </div>
        </Show>

        {/* error */}
        <Show when={flowState().stage === "error" && payload}>
          <div class="space-y-3">
            <div class="p-4 bg-[var(--color-status-error)]/10 border border-[var(--color-status-error)] rounded-lg">
              <p class="text-sm text-[var(--color-status-error)]">
                {flowState().errorMsg ?? "authentication failed"}
              </p>
            </div>
            <button
              class="w-full py-2 text-sm font-medium rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors"
              onClick={() => {
                flow.retry();
              }}
            >
              try again
            </button>
          </div>
        </Show>
      </div>
    </div>
  );
}
