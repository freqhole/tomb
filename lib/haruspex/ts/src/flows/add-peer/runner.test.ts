import { describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import { createAddPeer } from "../../solid/peers/add-peer.js";

import { createAddPeerFlow } from "./runner.js";
import { RegistrationAttemptError } from "../../webauthn/transport.js";
import type {
  AddPeerFlowDeps,
  AddPeerState,
  PendingRemote,
  PeerServerInfo,
  SavedRemote,
} from "./types.js";

const NODE_ID = "c".repeat(64);

const INFO: PeerServerInfo = {
  name: "hub",
  version: "1.0",
  requires_auth: true,
  knocking_enabled: false,
};

/** in-memory deps: a pending-remote store + scriptable network answers. */
function makeDeps(overrides: Partial<AddPeerFlowDeps> = {}): {
  deps: AddPeerFlowDeps;
  pendingStore: Map<string, PendingRemote>;
  remotes: SavedRemote[];
  timers: Array<{ id: string; ms: number; fire: () => void }>;
} {
  const pendingStore = new Map<string, PendingRemote>();
  const remotes: SavedRemote[] = [];
  const timers: Array<{ id: string; ms: number; fire: () => void }> = [];
  let nextId = 1;

  const deps: AddPeerFlowDeps = {
    getAllRemotes: async () => [...remotes],
    getAllPendingRemotes: async () => [...pendingStore.values()],
    getPendingRemoteByPeerAddr: async (addr) =>
      [...pendingStore.values()].find((p) => p.peer_addr === addr) ?? null,
    createPendingRemote: async (record) => {
      const created = { ...record, id: `p${nextId++}` };
      pendingStore.set(created.id, created);
      return created;
    },
    updatePendingRemote: async (id, patch) => {
      const existing = pendingStore.get(id);
      if (existing) pendingStore.set(id, { ...existing, ...patch });
    },
    deletePendingRemote: async (id) => {
      pendingStore.delete(id);
    },
    deletePendingRemoteByPeerAddr: async (addr) => {
      for (const [id, p] of pendingStore) {
        if (p.peer_addr === addr) pendingStore.delete(id);
      }
    },
    createRemote: async (input) => {
      const remote: SavedRemote = {
        remote_id: `r${nextId++}`,
        name: "hub",
        base_url: input.base_url,
        peer_addr: input.peer_addr,
      };
      remotes.push(remote);
      return remote;
    },
    getServerInfo: async () => INFO,
    whoami: async () => false,
    sendKnock: async () => {},
    checkKnockStatus: async () => "pending",
    authenticateHttp: async () => {},
    redeemInvite: async () => {},
    registerWithPasskey: async () => {},
    loginWithPasskey: async () => {},
    transportFor: (target) => (target.type === "p2p" ? "wasm" : "http"),
    scheduleTimer: (id, ms, fire) => {
      timers.push({ id, ms, fire });
      return () => {};
    },
    ...overrides,
  };
  return { deps, pendingStore, remotes, timers };
}

describe("createAddPeerFlow (bundled runner)", () => {
  it("publishes intermediate and same-step async state, and supports unsubscribing", async () => {
    const { deps } = makeDeps({
      authenticateHttp: async () => {
        throw new Error("sign in failed");
      },
    });
    const flow = createAddPeerFlow(deps);
    const states: AddPeerState[] = [];
    const unsubscribe = flow.subscribe((state) => states.push(state));
    const connecting = flow.dispatch({ type: "SUBMIT_URL", input: "https://hub.example" });
    expect(states.at(-1)?.step).toBe("testing");
    await connecting;
    expect(states.at(-1)?.step).toBe("auth");
    const authenticating = flow.dispatch({ type: "SUBMIT_AUTH", mode: "login", username: "alice" });
    expect(states.at(-1)).toMatchObject({ step: "auth", authPending: true });
    await authenticating;
    expect(states.at(-1)).toMatchObject({ step: "auth", error: "sign in failed" });
    expect(states.at(-1)).not.toMatchObject({ authPending: true });
    unsubscribe();
    const count = states.length;
    await flow.dispatch({ type: "MODAL_CLOSE" });
    expect(states).toHaveLength(count);
    flow.dispose();
  });

  it("does not start an obsolete connection after a cancelled duplicate lookup resolves", async () => {
    let finish!: (remotes: SavedRemote[]) => void;
    const getAllRemotes = vi.fn(
      () =>
        new Promise<SavedRemote[]>((resolve) => {
          finish = resolve;
        }),
    );
    const getServerInfo = vi.fn(async () => INFO);
    const { deps } = makeDeps({ getAllRemotes, getServerInfo });
    const flow = createAddPeerFlow(deps);
    const connecting = flow.dispatch({ type: "SUBMIT_URL", input: "https://old.example" });
    await vi.waitFor(() => expect(getAllRemotes).toHaveBeenCalledOnce());
    await flow.dispatch({ type: "MODAL_CLOSE" });
    finish([]);
    await connecting;
    expect(getServerInfo).not.toHaveBeenCalled();
    expect(flow.state().step).toBe("url");
    flow.dispose();
  });

  it("ignores an old dismiss timer after reopening and completing another target", async () => {
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    const { deps, timers } = makeDeps({ whoami: async () => true, onClose, onSuccess });
    const flow = createAddPeerFlow(deps);
    await flow.dispatch({ type: "SUBMIT_URL", input: "https://old.example" });
    await flow.dispatch({ type: "MODAL_OPEN" });
    await flow.dispatch({ type: "SUBMIT_URL", input: "https://new.example" });
    timers[0].fire();
    expect(onSuccess).not.toHaveBeenCalled();
    timers[1].fire();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onSuccess.mock.calls[0][0].base_url).toBe("https://new.example");
    flow.dispose();
  });

  it("notifies success before closing disposes the reactive owner, then ignores late callbacks", async () => {
    let dispose!: () => void;
    const onSuccess = vi.fn();
    const onClose = vi.fn(() => dispose());
    const { deps, timers } = makeDeps({ whoami: async () => true, onSuccess, onClose });
    const peer = createRoot((cleanup) => {
      dispose = cleanup;
      return createAddPeer(deps);
    });
    await peer.dispatch({ type: "SUBMIT_URL", input: "https://hub.example" });
    expect(peer.complete()?.remote.base_url).toBe("https://hub.example");
    timers[0].fire();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSuccess).toHaveBeenCalledOnce();
    timers[0].fire();
    expect(onSuccess).toHaveBeenCalledOnce();
  });

  it("retains signup fields, blocks new signup, and resumes only the original completion", async () => {
    const retryRegistration = vi.fn().mockResolvedValue({ success: true });
    const authenticateHttp = vi.fn().mockRejectedValue(
      new RegistrationAttemptError({
        error: "account write failed",
        registrationRecovery: true,
        retryRegistration,
      }),
    );
    const { deps, remotes } = makeDeps({ authenticateHttp });
    const flow = createAddPeerFlow(deps);
    await flow.dispatch({ type: "SUBMIT_URL", input: "https://hub.example" });
    const submit = {
      type: "SUBMIT_AUTH",
      mode: "register",
      username: "alice",
      inviteCode: "join",
    } as const;
    await flow.dispatch(submit);
    expect(flow.state()).toMatchObject({
      step: "auth",
      authData: { mode: "register", username: "alice", inviteCode: "join" },
      registrationRecovery: { registrationRecovery: true },
    });
    await flow.dispatch(submit);
    expect(authenticateHttp).toHaveBeenCalledOnce();
    await flow.dispatch({ type: "RETRY_REGISTRATION" });
    expect(retryRegistration).toHaveBeenCalledOnce();
    expect(flow.state().step).toBe("complete");
    expect(remotes).toHaveLength(1);
    flow.dispose();
  });

  it("discards a cancelled auth result rather than attaching its recovery to another hub", async () => {
    let reject!: (error: Error) => void;
    const { deps } = makeDeps({
      authenticateHttp: () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    });
    const flow = createAddPeerFlow(deps);
    await flow.dispatch({ type: "SUBMIT_URL", input: "https://first.example" });
    const pending = flow.dispatch({
      type: "SUBMIT_AUTH",
      mode: "register",
      username: "alice",
      inviteCode: "join",
    });
    await flow.dispatch({ type: "BACK" });
    await flow.dispatch({ type: "SUBMIT_URL", input: "https://second.example" });
    reject(
      new RegistrationAttemptError({
        error: "old completion failed",
        registrationRecovery: true,
        retryRegistration: async () => ({ success: true }),
      }),
    );
    await pending;
    expect(flow.state()).toMatchObject({
      step: "auth",
      url: "https://second.example",
      error: null,
    });
    expect(flow.state()).not.toHaveProperty("registrationRecovery");
    flow.dispose();
  });
  it("drives submit -> probe -> auth for an unauthed peer, persisting the pending stages", async () => {
    const { deps, pendingStore } = makeDeps();
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    const state = flow.state();
    expect(state.step).toBe("auth");
    const records = [...pendingStore.values()];
    expect(records).toHaveLength(1);
    expect(records[0].stage).toBe("connected");
    expect(records[0].server_name).toBe("hub");
    expect(records[0].transport).toBe("wasm");
  });

  it("short-circuits to complete when whoami already succeeds, then dismisses via the timer", async () => {
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    const { deps, pendingStore, timers } = makeDeps({
      whoami: async () => true,
      onSuccess,
      onClose,
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    expect(flow.state().step).toBe("complete");
    // pending record was deleted after the remote was created
    expect(pendingStore.size).toBe(0);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(1500);

    timers[0].fire();
    await Promise.resolve();
    expect(onClose).toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ peer_addr: NODE_ID }));
    expect(flow.state().step).toBe("url");
  });

  it("an http duplicate is rejected before persisting anything", async () => {
    const { deps, pendingStore } = makeDeps({
      getAllRemotes: async () => [
        { remote_id: "r0", name: "old hub", base_url: "https://music.example.com" },
      ],
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: "https://music.example.com" });

    const state = flow.state();
    expect(state.step).toBe("url");
    expect(state.step === "url" && state.error).toContain('already added as "old hub"');
    expect(pendingStore.size).toBe(0);
  });

  it("a p2p duplicate that probes as a non-player gracefully completes against the existing remote", async () => {
    const existing = { remote_id: "r0", name: "old player", peer_addr: NODE_ID };
    const { deps, pendingStore } = makeDeps({
      getAllRemotes: async () => [existing],
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    const state = flow.state();
    expect(state.step).toBe("complete");
    expect(state.step === "complete" && state.remote).toEqual(existing);
    // no new remote was created, no pending record left behind
    expect(pendingStore.size).toBe(0);
  });

  it("a p2p duplicate that probes as a player re-opens the pairing ui instead", async () => {
    const existing = {
      remote_id: "r0",
      name: "old player",
      peer_addr: NODE_ID,
    };
    const { deps } = makeDeps({
      getAllRemotes: async () => [existing],
      getServerInfo: async () => ({ ...INFO, player_device: true }),
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    const state = flow.state();
    expect(state.step).toBe("auth");
    expect(state.step === "auth" && state.serverInfo?.player_device).toBe(true);
  });

  it("defaults to the knock form for a knockable player_device peer, with request access <-> invite code round-tripping", async () => {
    const { deps } = makeDeps({
      getServerInfo: async () => ({ ...INFO, player_device: true, knocking_enabled: true }),
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    let state = flow.state();
    expect(state.step === "url" && state.subStep).toBe("knock_form");
    expect(state.step === "url" && state.serverInfo?.player_device).toBe(true);

    await flow.dispatch({ type: "USE_INVITE_CODE" });
    expect(flow.state().step).toBe("auth");

    // "don't have an invite code? request access from the admin"
    await flow.dispatch({ type: "REQUEST_ACCESS" });
    state = flow.state();
    expect(state.step === "url" && state.subStep).toBe("knock_form");
    expect(state.step === "url" && state.peerAddr).toBe(NODE_ID);
  });

  it("routes a knockable player_device peer to auth (pin form) when submitted with player intent", async () => {
    const { deps } = makeDeps({
      getServerInfo: async () => ({ ...INFO, player_device: true, knocking_enabled: true }),
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID, intent: "player" });

    const state = flow.state();
    expect(state.step).toBe("auth");
    expect(state.step === "auth" && state.serverInfo?.player_device).toBe(true);
  });

  it("routes an auth-rejected, non-knockable player_device probe to auth", async () => {
    let calls = 0;
    const { deps } = makeDeps({
      getServerInfo: async () => {
        calls++;
        if (calls === 1) throw new Error("403 Forbidden");
        return { ...INFO, player_device: true };
      },
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    expect(flow.state().step).toBe("auth");
  });

  it("marks the pending record failed with a mapped error when the probe throws", async () => {
    const { deps, pendingStore } = makeDeps({
      getServerInfo: async () => {
        throw new Error("connect timeout after 30s");
      },
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    const state = flow.state();
    expect(state.step).toBe("url");
    expect(state.step === "url" && state.error).toMatch(/timed out/);
    const records = [...pendingStore.values()];
    expect(records[0].stage).toBe("failed");
    expect(records[0].error_message).toMatch(/timed out/);
  });

  it("routes an auth-rejected probe to the knock form when knocking is enabled", async () => {
    let calls = 0;
    const { deps } = makeDeps({
      getServerInfo: async () => {
        calls++;
        // first read rejects with a 403; the public re-read succeeds
        if (calls === 1) throw new Error("403 Forbidden");
        return { ...INFO, knocking_enabled: true };
      },
    });
    const flow = createAddPeerFlow(deps);

    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });

    const state = flow.state();
    expect(state.step).toBe("url");
    expect(state.step === "url" && state.subStep).toBe("knock_form");
    expect(state.step === "url" && state.error).toMatch(/request access/);
  });

  it("runs the knock flow end to end and resumes it to completion", async () => {
    let knockStatus: "accepted" | "rejected" | "pending" | null = "pending";
    const sendKnock = vi.fn(async () => {});
    const { deps, pendingStore } = makeDeps({
      getServerInfo: async () => ({ ...INFO, knocking_enabled: true }),
      sendKnock,
      checkKnockStatus: async () => knockStatus,
      whoami: async () => knockStatus === "accepted",
    });
    const flow = createAddPeerFlow(deps);

    // submit -> knock form (knocking enabled, not authed)
    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });
    expect(flow.state().step === "url" && (flow.state() as { subStep: string }).subStep).toBe(
      "knock_form",
    );

    // send the knock
    await flow.dispatch({ type: "SUBMIT_KNOCK", username: "ed", message: "hello" });
    expect(sendKnock).toHaveBeenCalledWith(NODE_ID, "ed", "hello");
    expect(flow.state().step).toBe("knock_sent");
    const pending = [...pendingStore.values()][0];
    expect(pending.stage).toBe("knock_pending");
    expect(pending.knock_username).toBe("ed");

    // later: the knock has been accepted; the user retries from the list
    knockStatus = "accepted";
    await flow.dispatch({ type: "MODAL_OPEN" });
    await flow.dispatch({ type: "RETRY_PENDING", pending });

    expect(flow.state().step).toBe("complete");
    expect(pendingStore.size).toBe(0);
  });

  it("discards a probe result that was cancelled by BACK", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = makeDeps({
      getServerInfo: async () => {
        await gate;
        return INFO;
      },
    });
    const flow = createAddPeerFlow(deps);

    const submitted = flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });
    // give the duplicate check a chance to finish and the probe to start
    await new Promise((r) => setTimeout(r, 0));
    await flow.dispatch({ type: "BACK" });
    release();
    await submitted;

    // the machine stayed in url/input; the late probe result was discarded
    expect(flow.state().step).toBe("url");
  });

  it("dispose cancels timers and ignores further events", async () => {
    const cancel = vi.fn(() => {});
    const { deps } = makeDeps({
      whoami: async () => true,
      scheduleTimer: (_id, _ms, _fire) => cancel,
    });
    const flow = createAddPeerFlow(deps);
    await flow.dispatch({ type: "SUBMIT_URL", input: NODE_ID });
    expect(flow.state().step).toBe("complete");

    flow.dispose();
    expect(cancel).toHaveBeenCalled();
    expect(flow.send({ type: "MODAL_OPEN" })).toEqual([]);
  });
});
