// user profile settings view
//
// route: /settings/remotes/:remoteId/profile
// lets the authenticated user:
//   - update their own username
//   - generate a short-lived account-link invite code (to add a new passkey/device)
//   - manage their passkeys (moved here from passkeys-only view)

import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js";
import { useNavigate, useParams } from "@solidjs/router";
import { createProfile, type ProfileClient } from "@freqhole/haruspex/solid";
import { getClientForRemote, isCharnelAvailable } from "../../app/api/client";
import { isP2PRemote, type P2PRemote } from "../../app/services/storage/types";
import { getRemoteById } from "../../app/services/remotes/remoteManager";
import { registerWithWebauthnP2P } from "../../app/services/remotes/authService";
import { debug } from "../../utils/logger";
import { toast } from "../../components/feedback/Toast";
import { formatDate } from "../../utils/dateTime";

function buildLinkPayload(
  peerAddr: string,
  remoteName: string,
  description?: string | null
): string {
  const obj = {
    peer_addr: peerAddr,
    name: remoteName,
    description: description ?? null,
  };
  return btoa(JSON.stringify(obj));
}

function formatExpiresAt(expiresAt: number): string {
  if (!expiresAt) return "unknown expiry";
  const d = new Date(expiresAt * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function UserProfileView() {
  const params = useParams<{ remoteId: string }>();
  const navigate = useNavigate();
  const [addMode, setAddMode] = createSignal<"register" | "login" | null>(null);
  const [addUsername, setAddUsername] = createSignal("");
  const [addInviteCode, setAddInviteCode] = createSignal("");
  const [addBusy, setAddBusy] = createSignal(false);
  const [addError, setAddError] = createSignal<string | null>(null);
  const [linkPayload, setLinkPayload] = createSignal<string | null>(null);
  let cachedRemoteId: string | undefined;
  let cachedRemote: Promise<P2PRemote | null> | undefined;
  function loadRemote(remoteId: string): Promise<P2PRemote | null> {
    if (cachedRemoteId !== remoteId || !cachedRemote) {
      cachedRemoteId = remoteId;
      cachedRemote = getRemoteById(remoteId).then((remote) =>
        remote && isP2PRemote(remote) ? remote : null
      );
    }
    return cachedRemote;
  }
  const [remote] = createResource(() => params.remoteId, loadRemote);
  async function loadAuthClient() {
    const target = await loadRemote(params.remoteId);
    if (!target) throw new Error("remote not found or not a p2p remote");
    return (await getClientForRemote(target)).auth;
  }
  const profileClient: ProfileClient = {
    whoami: async () => (await loadAuthClient()).whoami(),
    listPasskeys: async () => (await loadAuthClient()).listPasskeys(),
    listOwnInvites: async () => (await loadAuthClient()).listOwnInvites(),
    updateUsername: async (body) => (await loadAuthClient()).updateUsername(body),
    generateSelfAccountLink: async () => (await loadAuthClient()).generateSelfAccountLink(),
    revokeOwnInvite: async (body) => (await loadAuthClient()).revokeOwnInvite(body),
    updatePasskeyName: async (body) => (await loadAuthClient()).updatePasskeyName(body),
    deletePasskey: async (body) => (await loadAuthClient()).deletePasskey(body),
  };
  const profile = createProfile(profileClient, {
    onSuccess: (message) => toast.success(message),
    onError: (message) => toast.error(message),
  });
  const {
    usernameInput,
    setUsernameInput,
    usernameBusy,
    usernameError,
    setUsernameError,
    usernameEditing,
    setUsernameEditing,
    inviteCodes,
    generatingInvite,
    revokingCode,
    editingNameId,
    setEditingNameId,
    nameInput,
    setNameInput,
    nameBusy,
    deleting,
    data: profileData,
    refetch,
    handleUpdateUsername,
    handleGenerateInvite,
    handleRevokeInvite,
    handleSavePasskeyName,
    handleDelete,
  } = profile;
  const data = createMemo(() => {
    const selectedRemote = remote();
    if (selectedRemote === null) return null;
    const profileSnapshot = profileData();
    if (!selectedRemote || !profileSnapshot) return undefined;
    return { remote: selectedRemote, ...profileSnapshot };
  });
  const loading = () => remote.loading || profileData.loading;
  let previousRemoteId = params.remoteId;
  createEffect(() => {
    const remoteId = params.remoteId;
    if (remoteId !== previousRemoteId) {
      previousRemoteId = remoteId;
      void refetch();
    }
  });
  createEffect(() => {
    const selectedRemote = remote();
    if (selectedRemote?.peer_addr) {
      setLinkPayload(
        buildLinkPayload(selectedRemote.peer_addr, selectedRemote.name, selectedRemote.description)
      );
    } else {
      setLinkPayload(null);
    }
  });

  // ---- passkey add ----
  async function handleAddPasskey() {
    const remote = data()?.remote;
    if (!remote) {
      console.log("[handleAddPasskey] no remote in data");
      setAddError("remote not loaded");
      return;
    }

    console.log("[handleAddPasskey] remote peer_addr:", remote.peer_addr?.slice(0, 16) + "...");
    const username = addUsername().trim();
    const inviteCode = addInviteCode().trim();

    if (!username) {
      setAddError("username is required");
      return;
    }
    if (!inviteCode) {
      setAddError("invite code is required");
      return;
    }

    setAddBusy(true);
    setAddError(null);
    try {
      console.log("[handleAddPasskey] registering passkey with username:", username);
      debug(
        "profile-passkey",
        "registering new passkey with username:",
        username,
        "peer:",
        remote.peer_addr!.slice(0, 16) + "..."
      );
      const result = await registerWithWebauthnP2P(remote.peer_addr!, username, inviteCode);

      debug(
        "profile-passkey",
        "register result:",
        result.success ? "success" : "error",
        result.error ?? ""
      );
      if (!result.success) {
        setAddError(result.error ?? "passkey registration failed");
        return;
      }
      toast.success("passkey registered");
      setAddMode(null);
      setAddUsername("");
      setAddInviteCode("");
      void refetch();
    } catch (e) {
      debug("profile-passkey", "register exception:", e);
      setAddError(e instanceof Error ? e.message : "passkey registration failed");
    } finally {
      setAddBusy(false);
    }
  }

  return (
    <div class="p-4 wide:p-6">
      {/* back nav */}
      <div class="mb-6">
        <button
          class="text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] transition-colors mb-3"
          onClick={() => navigate(`/settings/remotes`)}
        >
          back
        </button>
        <div>
          <h1 class="text-xl font-semibold text-[var(--color-text-primary)]">profile</h1>
          <Show when={data()?.remote}>
            <p class="text-sm text-[var(--color-text-muted)]">{data()!.remote.name}</p>
          </Show>
        </div>
      </div>

      <Show when={loading()}>
        <div class="flex items-center justify-center py-12">
          <div class="animate-spin rounded-full h-8 w-8 border-2 border-[var(--color-accent-500)] border-t-transparent" />
        </div>
      </Show>

      <Show when={!loading() && data() === null}>
        <p class="text-sm text-[var(--color-status-error)]">remote not found or not a p2p remote</p>
      </Show>

      <Show when={data()}>
        <div class="space-y-8">
          {/* username section */}
          <section>
            <h2 class="text-sm font-semibold text-[var(--color-text-primary)] mb-3 uppercase tracking-wide">
              username
            </h2>
            <Show
              when={usernameEditing()}
              fallback={
                <div class="flex items-center gap-3">
                  <span class="text-sm text-[var(--color-text-primary)] font-medium">
                    {data()!.currentUser?.username ?? "unknown"}
                  </span>
                  <Show when={data()!.currentUser?.role}>
                    <span class="text-xs text-[var(--color-text-muted)]">
                      ({data()!.currentUser!.role})
                    </span>
                  </Show>
                  <button
                    class="text-xs text-[var(--color-accent-500)] hover:underline"
                    onClick={() => {
                      setUsernameInput(data()!.currentUser?.username ?? "");
                      setUsernameError(null);
                      setUsernameEditing(true);
                    }}
                  >
                    edit
                  </button>
                </div>
              }
            >
              <div class="space-y-2">
                <input
                  type="text"
                  value={usernameInput()}
                  onInput={(e) => setUsernameInput(e.currentTarget.value)}
                  placeholder="new username"
                  class="w-full max-w-xs px-2 py-1.5 bg-[var(--color-bg-primary)] border border-[var(--color-border-default)] rounded text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent-primary)]"
                  disabled={usernameBusy()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleUpdateUsername();
                    if (e.key === "Escape") {
                      setUsernameEditing(false);
                      setUsernameError(null);
                    }
                  }}
                />
                <Show when={usernameError()}>
                  <p class="text-sm text-[var(--color-status-error)]">{usernameError()}</p>
                </Show>
                <div class="flex gap-2">
                  <button
                    class="px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors disabled:opacity-50"
                    onClick={() => void handleUpdateUsername()}
                    disabled={usernameBusy()}
                  >
                    {usernameBusy() ? "saving..." : "save"}
                  </button>
                  <button
                    class="px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors"
                    onClick={() => {
                      setUsernameEditing(false);
                      setUsernameError(null);
                    }}
                    disabled={usernameBusy()}
                  >
                    cancel
                  </button>
                </div>
              </div>
            </Show>
          </section>

          {/* invite code section */}
          <section>
            <div class="flex items-center justify-between mb-1">
              <h2 class="text-sm font-semibold text-[var(--color-text-primary)] uppercase tracking-wide">
                account-link invite codes
              </h2>
              <button
                class="px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors disabled:opacity-50"
                onClick={() => void handleGenerateInvite()}
                disabled={generatingInvite()}
              >
                {generatingInvite() ? "generating..." : "generate new code"}
              </button>
            </div>
            <p class="text-xs text-[var(--color-text-muted)] mb-3">
              one-time codes to link a new passkey or device to your account. each expires in 1
              hour.
            </p>
            <Show
              when={inviteCodes().length > 0}
              fallback={
                <p class="text-sm text-[var(--color-text-muted)] py-3 text-center border border-dashed border-[var(--color-border-subtle)] rounded-lg">
                  no active invite codes
                </p>
              }
            >
              <div class="space-y-2">
                <For each={inviteCodes()}>
                  {(invite) => (
                    <div class="p-3 bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] rounded-lg space-y-1.5">
                      <div class="flex items-center gap-2">
                        <code class="flex-1 font-mono text-sm text-[var(--color-text-primary)] bg-[var(--color-bg-primary)] px-2 py-1 rounded border border-[var(--color-border-subtle)] truncate">
                          {invite.code}
                        </code>
                        <button
                          class="shrink-0 px-2 py-1 text-xs rounded border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors"
                          onClick={() => {
                            void navigator.clipboard.writeText(invite.code);
                          }}
                        >
                          copy
                        </button>
                        <button
                          class="shrink-0 px-2 py-1 text-xs rounded border border-red-600/30 text-red-400 bg-red-600/10 hover:bg-red-600/20 transition-colors disabled:opacity-50"
                          onClick={() => void handleRevokeInvite(invite.code)}
                          disabled={revokingCode() === invite.code}
                        >
                          {revokingCode() === invite.code ? "revoking..." : "revoke"}
                        </button>
                      </div>
                      <p class="text-xs text-[var(--color-text-muted)]">
                        expires at {formatExpiresAt(invite.expires_at)}
                      </p>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </section>

          {/* passkeys section */}
          <section>
            <h2 class="text-sm font-semibold text-[var(--color-text-primary)] mb-3 uppercase tracking-wide">
              passkeys
            </h2>

            <Show
              when={data()!.passkeys.length > 0}
              fallback={
                <p class="text-sm text-[var(--color-text-muted)] py-4 text-center border border-dashed border-[var(--color-border-subtle)] rounded-lg mb-4">
                  no passkeys registered on this remote
                </p>
              }
            >
              <div class="space-y-2 mb-4">
                <For each={data()!.passkeys}>
                  {(passkey) => (
                    <div class="flex items-center justify-between p-3 bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] rounded-lg">
                      <div class="min-w-0 flex-1">
                        {/* passkey name - inline editable */}
                        <Show
                          when={editingNameId() === passkey.id}
                          fallback={
                            <button
                              class="text-xs text-left text-[var(--color-text-primary)] hover:text-[var(--color-accent-500)] transition-colors mb-0.5"
                              onClick={() => {
                                setNameInput(passkey.name ?? "");
                                setEditingNameId(passkey.id);
                              }}
                            >
                              {passkey.name ? (
                                passkey.name
                              ) : (
                                <span class="text-[var(--color-text-tertiary)] italic">
                                  add a label
                                </span>
                              )}
                            </button>
                          }
                        >
                          <div class="flex items-center gap-1.5 mb-0.5">
                            <input
                              type="text"
                              value={nameInput()}
                              onInput={(e) => setNameInput(e.currentTarget.value)}
                              placeholder="label this passkey"
                              class="px-1.5 py-0.5 bg-[var(--color-bg-primary)] border border-[var(--color-border-default)] rounded text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent-primary)] w-36"
                              disabled={nameBusy()}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void handleSavePasskeyName(passkey.id);
                                if (e.key === "Escape") setEditingNameId(null);
                              }}
                            />
                            <button
                              class="text-xs text-[var(--color-accent-500)] hover:underline disabled:opacity-50"
                              onClick={() => void handleSavePasskeyName(passkey.id)}
                              disabled={nameBusy()}
                            >
                              save
                            </button>
                            <button
                              class="text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                              onClick={() => setEditingNameId(null)}
                              disabled={nameBusy()}
                            >
                              cancel
                            </button>
                          </div>
                        </Show>
                        <p class="text-xs text-[var(--color-text-muted)] font-mono truncate">
                          id: {passkey.id.slice(0, 16)}...
                        </p>
                        <p class="text-xs text-[var(--color-text-muted)]">
                          registered {formatDate(passkey.created_at * 1000)}
                        </p>
                        <Show when={passkey.last_used_at}>
                          <p class="text-xs text-[var(--color-text-muted)]">
                            last used {formatDate(passkey.last_used_at! * 1000)}
                          </p>
                        </Show>
                      </div>
                      <button
                        class="ml-3 px-3 py-1.5 text-xs font-medium rounded-lg bg-red-600/20 hover:bg-red-600/30 text-red-400 border border-red-600/30 transition-colors disabled:opacity-50"
                        onClick={() => void handleDelete(passkey.id)}
                        disabled={deleting() === passkey.id}
                      >
                        {deleting() === passkey.id ? "deleting..." : "delete"}
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            {/* add passkey */}
            <Show when={!isCharnelAvailable()}>
              <Show
                when={addMode() !== null}
                fallback={
                  <button
                    class="w-full px-3 py-2 text-sm font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors disabled:opacity-50"
                    onClick={async () => {
                      const remote = data()?.remote;
                      if (!remote || !isP2PRemote(remote)) return;

                      try {
                        setAddBusy(true);
                        setAddError(null);

                        // generate an account-link invite code
                        const result = await profileClient.generateSelfAccountLink();
                        if (!result.success || !result.data) {
                          setAddError("failed to generate invite code");
                          return;
                        }

                        // pre-fill the form with username + generated code
                        setAddUsername(data()!.currentUser?.username ?? "");
                        setAddInviteCode(result.data.code);
                        setAddMode("register");
                      } catch (e) {
                        setAddError(
                          e instanceof Error ? e.message : "failed to generate invite code"
                        );
                      } finally {
                        setAddBusy(false);
                      }
                    }}
                    disabled={addBusy()}
                  >
                    {addBusy() ? "generating..." : "add new passkey"}
                  </button>
                }
              >
                <div class="p-4 bg-[var(--color-bg-secondary)] border border-[var(--color-border-default)] rounded-lg space-y-3">
                  <p class="text-sm text-[var(--color-text-secondary)]">
                    create a new passkey to link this browser to your account
                  </p>

                  <Show when={addError()}>
                    <p class="text-sm text-[var(--color-status-error)]">{addError()}</p>
                  </Show>

                  <div>
                    <label class="block text-xs font-medium text-[var(--color-text-primary)] mb-1">
                      username
                    </label>
                    <input
                      type="text"
                      value={addUsername()}
                      onInput={(e) => setAddUsername(e.currentTarget.value)}
                      placeholder="your username on this server"
                      class="w-full px-2 py-1.5 bg-[var(--color-bg-primary)] border border-[var(--color-border-default)] rounded text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent-primary)]"
                      disabled={addBusy()}
                    />
                  </div>

                  <div>
                    <label class="block text-xs font-medium text-[var(--color-text-primary)] mb-1">
                      invite code
                    </label>
                    <input
                      type="text"
                      value={addInviteCode()}
                      onInput={(e) => setAddInviteCode(e.currentTarget.value)}
                      placeholder="auto-generated account-link code"
                      class="w-full px-2 py-1.5 bg-[var(--color-bg-primary)] border border-[var(--color-border-default)] rounded text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-tertiary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-accent-primary)]"
                      disabled={addBusy()}
                    />
                  </div>

                  <div class="flex gap-2">
                    <button
                      class="flex-1 px-3 py-1.5 text-sm font-medium rounded-lg border border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] transition-colors"
                      onClick={() => {
                        setAddMode(null);
                        setAddError(null);
                      }}
                      disabled={addBusy()}
                    >
                      cancel
                    </button>
                    <button
                      class="flex-1 px-3 py-1.5 text-sm font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors disabled:opacity-50"
                      onClick={() => void handleAddPasskey()}
                      disabled={addBusy()}
                    >
                      {addBusy() ? "registering..." : "register passkey"}
                    </button>
                  </div>
                </div>
              </Show>
            </Show>

            {/* charnel/tauri: link via spume.freqhole.net */}
            <Show when={isCharnelAvailable()}>
              <div class="p-4 bg-[var(--color-bg-secondary)] border border-[var(--color-border-default)] rounded-lg space-y-3">
                <p class="text-sm text-[var(--color-text-secondary)]">
                  to add a passkey in the desktop app, open the link below in a browser where you
                  already have (or can register) a passkey. you will need an account-link invite
                  code from above.
                </p>
                <Show when={linkPayload()}>
                  {(payload) => {
                    const url = () =>
                      `https://spume.freqhole.net/?link=${encodeURIComponent(payload())}`;
                    return (
                      <div class="space-y-2">
                        <div class="p-2 bg-[var(--color-bg-primary)] border border-[var(--color-border-subtle)] rounded font-mono text-xs text-[var(--color-text-muted)] break-all">
                          {url()}
                        </div>
                        <button
                          class="w-full px-3 py-1.5 text-sm font-medium rounded-lg bg-[var(--color-accent-500)] hover:bg-[var(--color-accent-600)] text-white transition-colors"
                          onClick={() => {
                            void navigator.clipboard.writeText(url());
                          }}
                        >
                          copy link
                        </button>
                      </div>
                    );
                  }}
                </Show>
              </div>
            </Show>
          </section>
        </div>
      </Show>
    </div>
  );
}
