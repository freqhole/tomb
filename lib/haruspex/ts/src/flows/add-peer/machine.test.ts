import { describe, expect, it } from "vitest";

import {
  COMPLETE_DISMISS_MS,
  DISMISS_TIMER_ID,
  initialContext,
  projectState,
  transition,
  type AddPeerContext,
} from "./machine.js";
import type { AddPeerEffect, AddPeerEvent, PendingRemote, PeerServerInfo } from "./types.js";

const NODE_ID = "a".repeat(64);

const INFO: PeerServerInfo = {
  name: "test peer",
  description: null,
  version: "1.0",
  requires_auth: true,
  knocking_enabled: false,
};

function pendingRecord(overrides: Partial<PendingRemote> = {}): PendingRemote {
  return {
    id: "pending-1",
    peer_addr: NODE_ID,
    transport: "wasm",
    stage: "knock_pending",
    server_name: "test peer",
    server_description: null,
    server_version: "1.0",
    server_image_data: null,
    server_image_type: null,
    knock_username: "ed",
    knock_message: "hi",
    error_message: null,
    ...overrides,
  };
}

/** run a sequence of events, returning the final ctx and the effects of
 *  the LAST event. */
function run(
  events: AddPeerEvent[],
  start?: AddPeerContext,
): {
  ctx: AddPeerContext;
  effects: AddPeerEffect[];
} {
  let ctx = start ?? initialContext();
  let effects: AddPeerEffect[] = [];
  for (const event of events) {
    const result = transition(ctx, event);
    ctx = result.ctx;
    effects = result.effects;
  }
  return { ctx, effects };
}

function effectTypes(effects: AddPeerEffect[]): string[] {
  return effects.map((e) => e.type);
}

describe("SUBMIT_URL classification", () => {
  it("rejects empty input with an error, no effects", () => {
    const { ctx, effects } = run([{ type: "SUBMIT_URL", input: "   " }]);
    expect(ctx.step).toBe("url");
    expect(ctx.error).toMatch(/please enter/);
    expect(effects).toEqual([]);
  });

  it("classifies a 64-hex node id as p2p and starts the duplicate check", () => {
    const { ctx, effects } = run([{ type: "SUBMIT_URL", input: NODE_ID }]);
    expect(ctx.step).toBe("testing");
    expect(ctx.peerAddr).toBe(NODE_ID);
    expect(ctx.url).toBe("");
    expect(effects).toEqual([
      { type: "CHECK_DUPLICATE", target: { type: "p2p", peerAddr: NODE_ID } },
    ]);
  });

  it("does not guess transport for an unsupported key scheme", () => {
    for (const event of [
      { type: "SUBMIT_URL" as const, input: "future-v1:abcd" },
      { type: "RETRY_PENDING" as const, pending: pendingRecord({ peer_addr: "future-v1:abcd" }) },
    ]) {
      const { ctx, effects } = run([event]);
      expect(ctx.step).toBe("url");
      expect(ctx.error).toMatch(/please enter/);
      expect(effects).toEqual([]);
    }
  });

  it("classifies a hostname as http, normalizing scheme + trailing slash", () => {
    const { ctx, effects } = run([{ type: "SUBMIT_URL", input: "music.example.com/" }]);
    expect(ctx.step).toBe("testing");
    expect(ctx.url).toBe("https://music.example.com");
    expect(ctx.peerAddr).toBeNull();
    expect(effectTypes(effects)).toEqual(["CHECK_DUPLICATE"]);
  });

  it("rejects an unparseable url in place", () => {
    const { ctx, effects } = run([{ type: "SUBMIT_URL", input: "http://" }]);
    expect(ctx.step).toBe("url");
    expect(ctx.error).toMatch(/valid url/);
    expect(effects).toEqual([]);
  });
});

describe("duplicate rejection", () => {
  it("an http duplicate returns to url/input with a specific error", () => {
    const { ctx, effects } = run([
      { type: "SUBMIT_URL", input: "https://music.example.com" },
      { type: "DUPLICATE_RESULT", duplicate: { remote_id: "r0", name: "my server" } },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("input");
    expect(ctx.error).toContain('already added as "my server"');
    expect(effects).toEqual([]);
  });

  it("a p2p duplicate does NOT block outright - it proceeds to a connection probe", () => {
    const { ctx, effects } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      {
        type: "DUPLICATE_RESULT",
        duplicate: { remote_id: "r0", name: "old player", peer_addr: NODE_ID },
      },
    ]);
    expect(ctx.step).toBe("testing");
    expect(ctx.existingRemote).toEqual({ remote_id: "r0", name: "old player", peer_addr: NODE_ID });
    expect(effectTypes(effects)).toEqual([
      "UPSERT_PENDING",
      "CLEAR_QUERY_PARAM",
      "CHECK_CONNECTION",
    ]);
  });

  it("persists the pending record (stage testing) BEFORE probing", () => {
    const { effects } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      { type: "DUPLICATE_RESULT", duplicate: null },
    ]);
    // order is load-bearing: persist, clear query param, then probe
    expect(effectTypes(effects)).toEqual([
      "UPSERT_PENDING",
      "CLEAR_QUERY_PARAM",
      "CHECK_CONNECTION",
    ]);
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.peerAddr).toBe(NODE_ID);
    expect(upsert.patch.stage).toBe("testing");
    expect(upsert.patch.error_message).toBeNull();
  });
});

describe("re-scanning an already-saved p2p peer", () => {
  const existingPlayer = {
    remote_id: "r0",
    name: "old player",
    peer_addr: NODE_ID,
  };
  const toReprobe: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: existingPlayer },
  ];

  it("a live player_device probe re-opens the pairing ui, even though it's already saved", () => {
    const { ctx } = run([
      ...toReprobe,
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "needs_auth", serverInfo: { ...INFO, player_device: true } },
      },
    ]);
    expect(ctx.step).toBe("auth");
    expect(ctx.serverInfo?.player_device).toBe(true);
  });

  it("a live probe that ISN'T a player gracefully completes against the existing remote", () => {
    const { ctx, effects } = run([
      ...toReprobe,
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
    ]);
    expect(projectState(ctx)).toEqual({
      step: "complete",
      remote: existingPlayer,
      alreadyExisted: true,
    });
    expect(effects).toEqual([
      { type: "DELETE_PENDING_BY_ADDR", peerAddr: NODE_ID },
      { type: "SCHEDULE_TIMER", id: DISMISS_TIMER_ID, ms: COMPLETE_DISMISS_MS },
    ]);
  });

  it("already_authed against an existing, non-player remote also gracefully completes", () => {
    const { ctx } = run([
      ...toReprobe,
      { type: "CONNECTION_RESULT", outcome: { kind: "already_authed", serverInfo: INFO } },
    ]);
    expect(ctx.step).toBe("complete");
  });

  it("already_authed against an existing PLAYER remote routes to auth (not complete, not create) - regression: whoami only proves base peer trust, not current player-session membership, so it can't be trusted to skip the pin/session-access check (queryPlayerPresence, done by the host ui in the auth step) the way it safely can for a plain remote", () => {
    const { ctx, effects } = run([
      ...toReprobe,
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "already_authed", serverInfo: { ...INFO, player_device: true } },
      },
    ]);
    expect(ctx.step).toBe("auth");
    expect(ctx.serverInfo?.player_device).toBe(true);
    expect(ctx.existingRemote).toEqual(existingPlayer);
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.type).toBe("UPSERT_PENDING");
    expect(upsert.patch.stage).toBe("connected");
  });
});

describe("connection outcomes", () => {
  const toProbe: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: null },
  ];

  it("already_authed short-circuits to CREATE_REMOTE", () => {
    const { ctx, effects } = run([
      ...toProbe,
      { type: "CONNECTION_RESULT", outcome: { kind: "already_authed", serverInfo: INFO } },
    ]);
    expect(ctx.step).toBe("testing");
    expect(effects).toEqual([{ type: "CREATE_REMOTE", peerAddr: NODE_ID, url: "" }]);
  });

  it("needs_knock routes to url/knock_form and persists stage connected", () => {
    const { ctx, effects } = run([
      ...toProbe,
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "needs_knock", serverInfo: { ...INFO, knocking_enabled: true } },
      },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("knock_form");
    expect(ctx.serverInfo?.name).toBe("test peer");
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.patch.stage).toBe("connected");
    expect(upsert.patch.server_name).toBe("test peer");
  });

  it("needs_auth routes to auth and persists stage connected", () => {
    const { ctx, effects } = run([
      ...toProbe,
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
    ]);
    expect(ctx.step).toBe("auth");
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.patch.stage).toBe("connected");
  });

  it("failed persists stage failed with the error and returns to url/input", () => {
    const { ctx, effects } = run([
      ...toProbe,
      { type: "CONNECTION_RESULT", outcome: { kind: "failed", error: "peer offline" } },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("input");
    expect(ctx.error).toBe("peer offline");
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.patch.stage).toBe("failed");
    expect(upsert.patch.error_message).toBe("peer offline");
  });
});

describe("knock flow", () => {
  const toKnockForm: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: null },
    {
      type: "CONNECTION_RESULT",
      outcome: { kind: "needs_knock", serverInfo: { ...INFO, knocking_enabled: true } },
    },
  ];

  it("SUBMIT_KNOCK emits SEND_KNOCK with the form values", () => {
    const { effects } = run([
      ...toKnockForm,
      { type: "SUBMIT_KNOCK", username: "ed", message: "let me in" },
    ]);
    expect(effects).toEqual([
      { type: "SEND_KNOCK", peerAddr: NODE_ID, username: "ed", message: "let me in" },
    ]);
  });

  it("a successful knock persists stage knock_pending with username/message and enters knock_sent", () => {
    const { ctx, effects } = run([
      ...toKnockForm,
      { type: "SUBMIT_KNOCK", username: "ed", message: "let me in" },
      { type: "KNOCK_SENT_RESULT", ok: true },
    ]);
    expect(ctx.step).toBe("knock_sent");
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.patch.stage).toBe("knock_pending");
    expect(upsert.patch.knock_username).toBe("ed");
    expect(upsert.patch.knock_message).toBe("let me in");
  });

  it("a failed knock stays on the form with the error", () => {
    const { ctx, effects } = run([
      ...toKnockForm,
      { type: "SUBMIT_KNOCK", username: "ed", message: "hi" },
      { type: "KNOCK_SENT_RESULT", ok: false, error: "knock request failed" },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("knock_form");
    expect(ctx.error).toBe("knock request failed");
    expect(effects).toEqual([]);
  });

  it("USE_INVITE_CODE escapes the knock form to auth", () => {
    const { ctx } = run([...toKnockForm, { type: "USE_INVITE_CODE" }]);
    expect(ctx.step).toBe("auth");
  });
});

describe("knock-status re-check (RETRY_PENDING resume)", () => {
  const pending = pendingRecord();

  it("a knock-stage pending record triggers CHECK_KNOCK_STATUS", () => {
    const { ctx, effects } = run([{ type: "RETRY_PENDING", pending }]);
    expect(ctx.step).toBe("testing");
    expect(ctx.peerAddr).toBe(NODE_ID);
    expect(effects).toEqual([{ type: "CHECK_KNOCK_STATUS", pending }]);
  });

  it("a non-knock pending record re-runs the normal connection flow", () => {
    const { ctx, effects } = run([
      { type: "RETRY_PENDING", pending: pendingRecord({ stage: "failed" }) },
    ]);
    expect(ctx.step).toBe("testing");
    expect(effectTypes(effects)).toEqual(["CHECK_DUPLICATE"]);
  });

  it("accepted + authed deletes the pending record and creates the remote", () => {
    const { effects } = run([
      { type: "RETRY_PENDING", pending },
      { type: "KNOCK_STATUS_RESULT", outcome: { kind: "accepted_authed", serverInfo: INFO } },
    ]);
    expect(effects).toEqual([
      { type: "DELETE_PENDING", id: "pending-1" },
      { type: "CREATE_REMOTE", peerAddr: NODE_ID, url: "" },
    ]);
  });

  it("accepted + not authed deletes the pending record and routes to auth", () => {
    const { ctx, effects } = run([
      { type: "RETRY_PENDING", pending },
      { type: "KNOCK_STATUS_RESULT", outcome: { kind: "accepted_needs_auth", serverInfo: INFO } },
    ]);
    expect(ctx.step).toBe("auth");
    expect(effects).toEqual([{ type: "DELETE_PENDING", id: "pending-1" }]);
  });

  it("denied persists stage knock_rejected and returns to url/input with the error", () => {
    const { ctx, effects } = run([
      { type: "RETRY_PENDING", pending },
      { type: "KNOCK_STATUS_RESULT", outcome: { kind: "denied" } },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.error).toMatch(/rejected/);
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.patch.stage).toBe("knock_rejected");
  });

  it("still-pending returns to url/input with a status message, no effects", () => {
    const { ctx, effects } = run([
      { type: "RETRY_PENDING", pending },
      { type: "KNOCK_STATUS_RESULT", outcome: { kind: "pending" } },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.error).toMatch(/still pending/);
    expect(effects).toEqual([]);
  });
});

describe("auth step", () => {
  const toP2pAuth: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: null },
    { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
  ];
  const toHttpAuth: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: "https://music.example.com" },
    { type: "DUPLICATE_RESULT", duplicate: null },
    { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
  ];

  it("p2p login is an explicit error", () => {
    const { ctx, effects } = run([
      ...toP2pAuth,
      { type: "SUBMIT_AUTH", mode: "login", username: "ed" },
    ]);
    expect(ctx.error).toMatch(/login not yet supported for p2p/);
    expect(effects).toEqual([]);
  });

  it("p2p register without an invite code is an error", () => {
    const { ctx, effects } = run([
      ...toP2pAuth,
      { type: "SUBMIT_AUTH", mode: "register", username: "ed" },
    ]);
    expect(ctx.error).toMatch(/invite code required/);
    expect(effects).toEqual([]);
  });

  it("p2p register with an invite code emits AUTH_REDEEM_INVITE", () => {
    const { effects } = run([
      ...toP2pAuth,
      { type: "SUBMIT_AUTH", mode: "register", username: "ed", inviteCode: "abc" },
    ]);
    expect(effects).toEqual([
      { type: "AUTH_REDEEM_INVITE", peerAddr: NODE_ID, username: "ed", inviteCode: "abc" },
    ]);
  });

  it("http auth emits AUTH_HTTP", () => {
    const { effects } = run([
      ...toHttpAuth,
      { type: "SUBMIT_AUTH", mode: "login", username: "ed" },
    ]);
    expect(effects).toEqual([
      {
        type: "AUTH_HTTP",
        url: "https://music.example.com",
        mode: "login",
        username: "ed",
        inviteCode: undefined,
      },
    ]);
  });

  it("p2p passkey register requires an invite code", () => {
    const { ctx } = run([...toP2pAuth, { type: "PASSKEY_AUTH", mode: "register", username: "ed" }]);
    expect(ctx.error).toMatch(/invite code is required/);
  });

  it("auth success emits CREATE_REMOTE; failure stays with the error", () => {
    const ok = run([
      ...toP2pAuth,
      { type: "SUBMIT_AUTH", mode: "register", username: "ed", inviteCode: "abc" },
      { type: "AUTH_RESULT", ok: true },
    ]);
    expect(ok.effects).toEqual([{ type: "CREATE_REMOTE", peerAddr: NODE_ID, url: "" }]);

    const fail = run([
      ...toP2pAuth,
      { type: "SUBMIT_AUTH", mode: "register", username: "ed", inviteCode: "abc" },
      { type: "AUTH_RESULT", ok: false, error: "bad invite" },
    ]);
    expect(fail.ctx.step).toBe("auth");
    expect(fail.ctx.error).toBe("bad invite");
  });
});

describe("completion", () => {
  const remote = { remote_id: "r1", name: "test peer", peer_addr: NODE_ID };
  const toCreate: AddPeerEvent[] = [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: null },
    { type: "CONNECTION_RESULT", outcome: { kind: "already_authed", serverInfo: INFO } },
  ];

  it("REMOTE_CREATED enters complete, deletes the pending record, and schedules the dismiss timer", () => {
    const { ctx, effects } = run([...toCreate, { type: "REMOTE_CREATED", ok: true, remote }]);
    expect(projectState(ctx)).toEqual({ step: "complete", remote, alreadyExisted: false });
    expect(effects).toEqual([
      { type: "DELETE_PENDING_BY_ADDR", peerAddr: NODE_ID },
      { type: "SCHEDULE_TIMER", id: DISMISS_TIMER_ID, ms: COMPLETE_DISMISS_MS },
    ]);
  });

  it("a duplicate-remote creation failure returns to url/input with the error", () => {
    const { ctx } = run([
      ...toCreate,
      { type: "REMOTE_CREATED", ok: false, error: "remote already exists" },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("input");
    expect(ctx.error).toBe("remote already exists");
  });

  it("the dismiss timer resets the machine and fires close + success", () => {
    const { ctx, effects } = run([
      ...toCreate,
      { type: "REMOTE_CREATED", ok: true, remote },
      { type: "TIMER_FIRED", id: DISMISS_TIMER_ID },
    ]);
    expect(ctx.step).toBe("url");
    expect(effects).toEqual([{ type: "CALL_ON_SUCCESS", remote }, { type: "CALL_ON_CLOSE" }]);
  });
});

describe("COMPLETE_PEER_ADDR external push", () => {
  it("completes from mid-knock when the address matches the staged peer", () => {
    const { ctx, effects } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      { type: "DUPLICATE_RESULT", duplicate: null },
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "needs_knock", serverInfo: { ...INFO, knocking_enabled: true } },
      },
      { type: "SUBMIT_KNOCK", username: "ed", message: "hi" },
      { type: "KNOCK_SENT_RESULT", ok: true },
      // now in knock_sent; the acceptance push arrives over p2p
      { type: "COMPLETE_PEER_ADDR", peerAddr: NODE_ID },
    ]);
    expect(ctx.step).toBe("testing");
    expect(effects).toEqual([{ type: "CREATE_REMOTE", peerAddr: NODE_ID, url: "" }]);
  });

  it("matches a loaded pending record even when nothing is staged", () => {
    const { ctx, effects } = run([
      { type: "MODAL_OPEN" },
      { type: "PENDING_LOADED", records: [pendingRecord()] },
      { type: "COMPLETE_PEER_ADDR", peerAddr: NODE_ID },
    ]);
    expect(ctx.step).toBe("testing");
    expect(effectTypes(effects)).toEqual(["CREATE_REMOTE"]);
  });

  it("ignores a non-matching address", () => {
    const { ctx, effects } = run([
      { type: "MODAL_OPEN" },
      { type: "COMPLETE_PEER_ADDR", peerAddr: "b".repeat(64) },
    ]);
    expect(ctx.step).toBe("url");
    expect(effects).toEqual([]);
  });
});

describe("back / cancel / lifecycle", () => {
  it("publishes the address draft and retains it after a failed probe", () => {
    const { ctx } = run([
      { type: "MODAL_OPEN", initialInput: "https://first.example" },
      { type: "INPUT_CHANGE", input: "https://edited.example" },
      { type: "SUBMIT_URL", input: "https://edited.example" },
      { type: "DUPLICATE_RESULT", duplicate: null },
      { type: "CONNECTION_RESULT", outcome: { kind: "failed", error: "offline" } },
      { type: "INPUT_CHANGE", input: "https://next.example", preserveError: true },
    ]);
    expect(projectState(ctx)).toMatchObject({
      step: "url",
      input: "https://next.example",
      error: "offline",
    });
  });

  it.each(["connected", "knock_pending"] as const)(
    "keeps a typed draft when retrying a %s record",
    (stage) => {
      const { ctx } = run([
        { type: "INPUT_CHANGE", input: "https://draft.example" },
        { type: "RETRY_PENDING", pending: pendingRecord({ stage }) },
        { type: "BACK" },
      ]);
      expect(projectState(ctx)).toMatchObject({ step: "url", input: "https://draft.example" });
    },
  );

  it("uses the pending address as the draft when retrying an empty field", () => {
    const { ctx } = run([
      { type: "INPUT_CHANGE", input: "  " },
      { type: "RETRY_PENDING", pending: pendingRecord() },
      { type: "BACK" },
    ]);
    expect(projectState(ctx)).toMatchObject({ step: "url", input: NODE_ID });
  });

  it("BACK from testing cancels the in-flight probe", () => {
    const { ctx, effects } = run([{ type: "SUBMIT_URL", input: NODE_ID }, { type: "BACK" }]);
    expect(ctx.step).toBe("url");
    expect(effects).toEqual([{ type: "CANCEL_IN_FLIGHT" }]);
  });

  it("BACK from auth returns to url/input without effects", () => {
    const { ctx, effects } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      { type: "DUPLICATE_RESULT", duplicate: null },
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
      { type: "BACK" },
    ]);
    expect(ctx.step).toBe("url");
    expect(effects).toEqual([]);
  });

  it("MODAL_OPEN resets and loads pending remotes; MODAL_CLOSE cancels and closes", () => {
    const open = run([{ type: "MODAL_OPEN", initialInput: NODE_ID }]);
    expect(open.ctx.input).toBe(NODE_ID);
    expect(open.effects).toEqual([{ type: "LOAD_PENDING_REMOTES" }]);

    const close = run([{ type: "SUBMIT_URL", input: NODE_ID }, { type: "MODAL_CLOSE" }]);
    expect(close.ctx).toEqual(initialContext());
    expect(close.effects).toEqual([{ type: "CANCEL_IN_FLIGHT" }, { type: "CALL_ON_CLOSE" }]);
  });

  it("stale async results in the wrong step are ignored", () => {
    // a CONNECTION_RESULT arriving after BACK returned to url must not move the machine
    const { ctx, effects } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      { type: "BACK" },
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo: INFO } },
    ]);
    expect(ctx.step).toBe("url");
    expect(effects).toEqual([]);
  });
});

describe("knockable player_device peers", () => {
  const PLAYER_KNOCK: PeerServerInfo = { ...INFO, player_device: true, knocking_enabled: true };
  const probe = (intent?: "player"): AddPeerEvent[] => [
    { type: "SUBMIT_URL", input: NODE_ID, intent },
    { type: "DUPLICATE_RESULT", duplicate: null },
  ];

  it("defaults to the knock form (not the invite code form) and persists stage connected", () => {
    const { ctx, effects } = run([
      ...probe(),
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_knock", serverInfo: PLAYER_KNOCK } },
    ]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("knock_form");
    expect(ctx.serverInfo?.player_device).toBe(true);
    const upsert = effects[0] as Extract<AddPeerEffect, { type: "UPSERT_PENDING" }>;
    expect(upsert.type).toBe("UPSERT_PENDING");
    expect(upsert.patch.stage).toBe("connected");
  });

  it("carries an auth-rejection hint onto the knock form", () => {
    const { ctx } = run([
      ...probe(),
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "needs_knock", serverInfo: PLAYER_KNOCK, error: "access denied" },
      },
    ]);
    expect(ctx.subStep).toBe("knock_form");
    expect(ctx.error).toBe("access denied");
  });

  it("routes to auth with player intent (scanned player qr / player reconnect)", () => {
    const { ctx } = run([
      ...probe("player"),
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_knock", serverInfo: PLAYER_KNOCK } },
    ]);
    expect(ctx.step).toBe("auth");
    expect(ctx.playerIntent).toBe(true);
  });

  it("routes to auth when already authed (no access to request)", () => {
    const { ctx, effects } = run([
      ...probe(),
      { type: "CONNECTION_RESULT", outcome: { kind: "already_authed", serverInfo: PLAYER_KNOCK } },
    ]);
    expect(ctx.step).toBe("auth");
    expect(effectTypes(effects)).toEqual(["UPSERT_PENDING"]);
  });

  it("routes an already-saved player to auth so the pin/presence check still runs", () => {
    const { ctx } = run([
      { type: "SUBMIT_URL", input: NODE_ID },
      { type: "DUPLICATE_RESULT", duplicate: { remote_id: "r0", name: "p", peer_addr: NODE_ID } },
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_knock", serverInfo: PLAYER_KNOCK } },
    ]);
    expect(ctx.step).toBe("auth");
  });

  it("a later attempt without player intent resets it", () => {
    const { ctx } = run([
      ...probe("player"),
      { type: "BACK" },
      ...probe(),
      { type: "CONNECTION_RESULT", outcome: { kind: "needs_knock", serverInfo: PLAYER_KNOCK } },
    ]);
    expect(ctx.playerIntent).toBe(false);
    expect(ctx.subStep).toBe("knock_form");
  });
});

describe("REQUEST_ACCESS", () => {
  const toAuth = (serverInfo: PeerServerInfo): AddPeerEvent[] => [
    { type: "SUBMIT_URL", input: NODE_ID },
    { type: "DUPLICATE_RESULT", duplicate: null },
    { type: "CONNECTION_RESULT", outcome: { kind: "needs_auth", serverInfo } },
  ];

  it("moves auth -> knock form for a knockable p2p peer, keeping peer + server info", () => {
    const info = { ...INFO, knocking_enabled: true };
    const { ctx, effects } = run([
      ...toAuth(info),
      { type: "SUBMIT_AUTH", mode: "register", username: "ed" }, // leaves an error behind
      { type: "REQUEST_ACCESS" },
    ]);
    expect(effects).toEqual([]);
    expect(projectState(ctx)).toEqual({
      step: "url",
      subStep: "knock_form",
      input: NODE_ID,
      error: null,
      pendingRemotes: [],
      serverInfo: info,
      peerAddr: NODE_ID,
    });
  });

  it("then lets the knock be submitted", () => {
    const { effects } = run([
      ...toAuth({ ...INFO, knocking_enabled: true }),
      { type: "REQUEST_ACCESS" },
      { type: "SUBMIT_KNOCK", username: "ed", message: "hi" },
    ]);
    expect(effectTypes(effects)).toEqual(["SEND_KNOCK"]);
  });

  it("is a no-op when knocking is disabled", () => {
    const { ctx } = run([...toAuth(INFO), { type: "REQUEST_ACCESS" }]);
    expect(ctx.step).toBe("auth");
  });

  it("is a no-op for an http remote", () => {
    const { ctx } = run([
      { type: "SUBMIT_URL", input: "https://music.example.com" },
      { type: "DUPLICATE_RESULT", duplicate: null },
      {
        type: "CONNECTION_RESULT",
        outcome: { kind: "needs_auth", serverInfo: { ...INFO, knocking_enabled: true } },
      },
      { type: "REQUEST_ACCESS" },
    ]);
    expect(ctx.step).toBe("auth");
  });

  it("is a no-op outside the auth step", () => {
    const { ctx } = run([{ type: "REQUEST_ACCESS" }]);
    expect(ctx.step).toBe("url");
    expect(ctx.subStep).toBe("input");
  });
});
