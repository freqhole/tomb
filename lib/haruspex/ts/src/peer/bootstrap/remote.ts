import { z } from "zod";
import { createRemotePeer, type BridgeReply, type Channel, type RemotePeer } from "../remote.js";
import type { Bootstrap, BootstrapError, BootstrapOffer, BootstrapResult, BootstrapState } from "./bootstrap.js";

type RemoteBootstrapState = Exclude<BootstrapState, { phase: "ready" }> |
  { readonly phase: "ready"; readonly peer: RemotePeer };

export interface RemoteBootstrap extends Omit<Bootstrap, "state" | "subscribe"> {
  state(): RemoteBootstrapState;
  subscribe(listener: (state: RemoteBootstrapState) => void): () => void;
}

const invalidProfile = z.object({
  field: z.enum(["name", "bio", "avatar", "accent"]),
  error: z.enum([
    "display_name_required", "display_name_too_long", "display_name_forbidden_character",
    "bio_too_long", "bio_too_many_lines", "bio_forbidden_character", "avatar_too_large", "avatar_invalid", "handle_invalid",
    "accent_invalid",
  ]),
});
const refusal = z.enum(["busy", "identity_exists", "link_unavailable"]);
const errorSchema = z.union([
  z.object({ reason: refusal }),
  z.object({ reason: z.literal("failed"), detail: z.string() }),
  invalidProfile.extend({ reason: z.literal("invalid_profile") }),
]);
const capabilitiesSchema = z.object({ connectExisting: z.boolean(), restore: z.literal(false) });
const offerSchema = z.object({
  text: z.string().min(1),
  phase: z.enum({
    showing_offer: "showing_offer", awaiting_request: "awaiting_request", comparing_code: "comparing_code",
    awaiting_add: "awaiting_add", accepting: "accepting", receiving: "receiving", done: "done", failed: "failed",
  } satisfies { [Phase in BootstrapOffer["phase"]]: Phase }),
  words: z.array(z.string()).length(4).optional(),
});
const stateSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.enum(["checking", "empty", "creating", "ready"]) }),
  z.object({ phase: z.literal("linking"), offer: offerSchema.nullish() }),
  z.object({ phase: z.literal("failed"), error: errorSchema }),
]);
const failed = (cause: unknown): BootstrapError =>
  ({ ok: false, reason: "failed", detail: cause instanceof Error ? cause.message : String(cause) });

function bridgeError({ error }: Extract<BridgeReply, { ok: false }>): BootstrapError {
  const parsed = errorSchema.safeParse({ reason: error.code, detail: error.message, field: error.field, error: error.message });
  return parsed.success ? { ok: false, ...parsed.data } : failed(`${error.code}: ${error.message}`);
}

/** use a channel when the shell forwards change events; a call alone can follow an active link. */
export function createRemoteBootstrap(call: Channel | Channel["call"]): RemoteBootstrap {
  const channel: Channel = typeof call === "function" ? { call, onEvent: () => () => {} } : call;
  const peer = createRemotePeer(channel);
  const listeners = new Set<(state: RemoteBootstrapState) => void>();
  let state: RemoteBootstrapState = { phase: "checking" };
  let capabilities: ReturnType<Bootstrap["capabilities"]> = { connectExisting: false, restore: false };
  let last: string | undefined;
  let stopEvent: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();

  function publish(next: RemoteBootstrapState) {
    state = next;
    for (const listener of listeners) {
      try { listener(next); }
      catch (error) { console.error("bootstrap change listener failed", error); }
    }
  }

  function schedulePoll() {
    if (typeof call !== "function" || state.phase !== "linking" || listeners.size === 0 || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      refreshOnChange();
    }, 200);
  }

  function refresh(): Promise<BootstrapResult> {
    const read = tail.then(async (): Promise<BootstrapResult> => {
      try {
        const reply = await channel.call({ method: "bootstrap_state", params: {} });
        if (!reply.ok) return bridgeError(reply);
        const wire = stateSchema.parse(reply.value);
        const nextCapabilities = z.object({ capabilities: capabilitiesSchema }).parse(reply.value).capabilities;
        const fingerprint = JSON.stringify([wire, nextCapabilities]);
        if (last !== fingerprint) {
          last = fingerprint;
          capabilities = nextCapabilities;
          switch (wire.phase) {
            case "ready": publish({ phase: "ready", peer }); break;
            case "failed": publish({ phase: "failed", error: { ok: false, ...wire.error } }); break;
            case "linking": publish({ phase: "linking", offer: wire.offer ?? undefined }); break;
            default: publish({ phase: wire.phase });
          }
        }
        schedulePoll();
        return state.phase === "failed" ? state.error : { ok: true };
      } catch (error) {
        last = undefined;
        const result = failed(error);
        publish({ phase: "failed", error: result });
        return result;
      }
    });
    tail = read.then(() => {});
    return read;
  }

  function refreshOnChange() { void refresh(); }

  async function command(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<BridgeReply> {
    let reply: BridgeReply;
    try { reply = await channel.call({ method, params }); }
    catch (error) {
      return { ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } };
    }
    await refresh();
    return reply;
  }

  async function done(method: string, params?: Readonly<Record<string, unknown>>): Promise<BootstrapResult> {
    const reply = await command(method, params);
    return reply.ok ? { ok: true } : bridgeError(reply);
  }

  return {
    state: () => state,
    capabilities: () => capabilities,
    subscribe(listener) {
      listeners.add(listener);
      stopEvent ??= channel.onEvent(({ type }) => { if (type === "changed") refreshOnChange(); });
      schedulePoll();
      return () => {
        listeners.delete(listener);
        if (listeners.size !== 0) return;
        stopEvent?.();
        stopEvent = undefined;
        clearTimeout(timer);
        timer = undefined;
      };
    },
    open: refresh,
    createIdentity: (input) => done("bootstrap_create_identity", { ...input }),
    async connectExisting(draft): Promise<BootstrapResult<string>> {
      const reply = await command("bootstrap_connect_existing", draft === undefined ? {} : { draft });
      if (!reply.ok) return bridgeError(reply);
      const text = z.string().min(1).safeParse(reply.value);
      return text.success ? { ok: true, value: text.data } : failed("the bridge sent an invalid link offer");
    },
    confirmLink(accepted) {
      const offer = state.phase === "linking" ? state.offer?.text : undefined;
      return offer === undefined ? Promise.resolve({ ok: false, reason: "busy" })
        : done("bootstrap_confirm_link", { offer, accepted });
    },
    cancel: () => done("bootstrap_cancel"),
  };
}
