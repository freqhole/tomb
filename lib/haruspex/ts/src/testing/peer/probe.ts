import { encodeLink, linkHello } from "../../devices/link/wire.js";
import { AVATAR_FEATURES } from "../../avatar/messages.js";
import { base64url } from "../../identity/foundation/base64url.js";
import type { PeerKey } from "../../identity/index.js";
import { inboxDeterministicId, type InboxItemDelivery } from "../../inbox/model.js";
import { inboxDeliveryToWire } from "../../inbox/record.js";
import { GROUP_FEATURES, type GroupMessage } from "../../peer/core/groups/wire.js";
import { decodeWire, encodeWire, RELAY_PULL_FEATURE, type WireMessage } from "../../peer/core/relay/session.js";
import { INBOX_ITEM_KIND } from "../../protocol/client/relay.js";
import { INBOX_FEATURE, INBOX_VERSION } from "../../protocol/features.js";
import type { KnockRequestMessage, ProfileResponseMessage } from "../../protocol/messages.js";
import { canonicalJson } from "../../record/canonical.js";
import { RELAY_ITEMS_FEATURE } from "../../relay/messages.js";
import { RecordIdSchema, type UnixMillis } from "../../social/core/primitives.js";
import type { Transport } from "../../transport/ports.js";

export function createProbe(transport: Transport) {
  let last: { replies: number; closed: number; pullAdvertised: boolean } | undefined;
  let profileReply: unknown;
  let relayReply: unknown;
  let avatarReply: "picture" | "none" | "silent" | undefined;
  return {
    read: () => last,
    async groups(to: PeerKey, identity: PeerKey, messages: readonly GroupMessage[]) {
      const dial = await transport.dial(to);
      if (!dial.ok) return { ok: false as const, error: `group probe dial failed: ${dial.error.kind}` };
      const { stream } = dial;
      try {
        await stream.send(encodeWire({ type: "hello", v: 1, nodeId: identity,
          capabilities: { browse: "knock", features: GROUP_FEATURES } }));
        for await (const frame of stream.frames()) {
          if (decodeWire(frame)?.type !== "hello-ok") continue;
          for (const message of messages) await stream.send(encodeWire(message));
          break;
        }
        return { ok: true as const };
      } finally {
        stream.close();
      }
    },
    /** writes one raw frame to `to` and closes the stream without reading a reply. */
    async raw(to: PeerKey, frame: Uint8Array) {
      const dial = await transport.dial(to);
      if (!dial.ok) return { ok: false as const, error: `probe dial failed: ${dial.error.kind}` };
      try {
        await dial.stream.send(frame);
        return { ok: true as const };
      } finally {
        dial.stream.close();
      }
    },
    async send(to: PeerKey, kind: unknown, frames: unknown, knock?: Pick<KnockRequestMessage, "app" | "scope" | "knockId">) {
      if (kind !== "hello" && kind !== "relay-put" && kind !== "pull" && kind !== "device-link" && kind !== "knock") {
        return { ok: false as const, error: "unknown probe message" };
      }
      const count = frames ?? 1;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 250) {
        return { ok: false as const, error: "expected 1 to 250 probe frames" };
      }
      const message: WireMessage = kind === "relay-put"
        ? { type: "haruspex:relay-put", v: 1, kind: "app:probe", target: to, payload: "YQ" }
        : kind === "knock" ? { type: "knock-request", v: 1, nodeId: transport.self, knockId: "fixture-knock",
          scope: { kind: "browse" }, message: "", ext: {}, ...knock }
        : {
            type: "hello", v: 1, nodeId: transport.self,
            capabilities: { browse: "knock", features: {
              [RELAY_ITEMS_FEATURE]: 1, ...(kind === "pull" && { [RELAY_PULL_FEATURE]: 1 }),
            } },
          };
      // a device-link hello is the opening the new device of a link ceremony waits for.
      const frame = kind === "device-link" ? encodeLink(linkHello(transport.self, "hello")) : encodeWire(message);
      last = { replies: 0, closed: 0, pullAdvertised: false };
      for (let index = 0; index < count; index++) {
        const dial = await transport.dial(to);
        if (!dial.ok) return { ok: false as const, error: `probe dial failed: ${dial.error.kind}` };
        try {
          await dial.stream.send(frame);
          let answered = false;
          for await (const response of dial.stream.frames()) {
            answered = true;
            last.replies++;
            const decoded = decodeWire(response);
            if (decoded?.type === "hello-ok" && decoded.capabilities.features?.[RELAY_PULL_FEATURE] !== undefined) {
              last.pullAdvertised = true;
            }
            if (kind !== "pull") break;
          }
          if (kind === "pull" || !answered) last.closed++;
        } finally {
          dial.stream.close();
        }
      }
      return { ok: true as const };
    },
    /** asks `to` for its profile as this probe's key would see it: the reply, or "silent". */
    async profile(to: PeerKey) {
      const dial = await transport.dial(to);
      if (!dial.ok) return { ok: false as const, error: "could not dial profile probe" };
      try {
        await dial.stream.send(encodeWire({ type: "profile-request", v: 1 }));
        const response = await dial.stream.frames()[Symbol.asyncIterator]().next();
        const reply = response.done ? undefined : decodeWire(response.value) as ProfileResponseMessage | undefined;
        profileReply = reply === undefined ? "silent" : {
          name: reply.username, bio: reply.bio, avatar: reply.avatarDataUrl, accent: reply.accentColor ?? null,
          ext: extVersions(reply.ext as Record<string, { v: number }> | undefined), status: reply.status ?? null,
        };
      } finally {
        dial.stream.close();
      }
      return { ok: true as const };
    },
    readProfile: () => profileReply,
    /**
     * says hello with relay-items 2 and sends `message` to `to`: the reply, or "silent". with
     * `then`, `message` goes out raw and `then` follows on the same stream; the first reply is
     * recorded, so any answer to `message` would come before the one to `then`.
     */
    async relay(to: PeerKey, message: unknown, then?: unknown) {
      const dial = await transport.dial(to);
      if (!dial.ok) return { ok: false as const, error: "could not dial relay probe" };
      try {
        const { stream } = dial;
        const frames = stream.frames()[Symbol.asyncIterator]();
        await stream.send(encodeWire({ type: "hello", v: 1, nodeId: transport.self,
          capabilities: { browse: "knock", features: { [RELAY_ITEMS_FEATURE]: 2 } } }));
        const first = await frames.next();
        if (first.done || decodeWire(first.value)?.type !== "hello-ok") relayReply = "silent";
        else {
          if (then !== undefined) await stream.send(new TextEncoder().encode(JSON.stringify(message)));
          await stream.send(encodeWire((then ?? message) as WireMessage));
          const response = await frames.next();
          relayReply = (response.done ? undefined : decodeWire(response.value)) ?? "silent";
        }
      } finally {
        dial.stream.close();
      }
      return { ok: true as const };
    },
    readRelay: () => relayReply,
    /** asks `to` for the picture `hash` as `identity`: "picture" when served, "none" when refused, or "silent". */
    async avatar(to: PeerKey, identity: PeerKey, hash: string) {
      const dial = await transport.dial(to);
      if (!dial.ok) return { ok: false as const, error: "could not dial avatar probe" };
      try {
        const { stream } = dial;
        const frames = stream.frames()[Symbol.asyncIterator]();
        await stream.send(encodeWire({ type: "hello", v: 1, nodeId: identity,
          capabilities: { browse: "knock", features: AVATAR_FEATURES } }));
        const first = await frames.next();
        if (first.done || decodeWire(first.value)?.type !== "hello-ok") avatarReply = "silent";
        else {
          await stream.send(encodeWire({ type: "haruspex:avatar-request", v: 1, hash }));
          const response = await frames.next();
          const reply = response.done ? undefined : decodeWire(response.value);
          avatarReply = reply?.type !== "haruspex:avatar" ? "silent" : reply.data === null ? "none" : "picture";
        }
      } finally {
        dial.stream.close();
      }
      return { ok: true as const };
    },
    readAvatar: () => avatarReply,
    /**
     * sends one `app-added` inbox item claiming to come from `claim`, over a stream that carries
     * this probe's real identity, and records `taken`, the refusal code, or `silent`.
     */
    async added(to: PeerKey, device: PeerKey, claim: PeerKey, app: string, now: number) {
      relayReply = await sendAppAdded(transport, transport.self, device, {
        sourceItemId: `app-added:${app}:probe`, app, from: claim, to, expiresAt: now + 86_400_000,
      });
      return { ok: true as const };
    },
  };
}

/**
 * one direct `app-added` exchange, as the sending authority runs it: hello with inbox 1, then
 * one relay-items frame. returns `taken`, the refusal code, the odd reply, or `silent`.
 */
export async function sendAppAdded(
  transport: Transport, sender: PeerKey, device: PeerKey,
  notice: { sourceItemId: string; app: string; from: PeerKey; to: PeerKey; expiresAt: number },
): Promise<unknown> {
  const item: InboxItemDelivery = {
    sourceItemId: RecordIdSchema.parse(notice.sourceItemId), kind: "app-added", app: notice.app, from: notice.from,
    to: [notice.to], summary: { title: notice.app }, open: [], actions: ["dismiss"],
    expiresAt: notice.expiresAt as UnixMillis, ext: {}, extra: {},
  };
  const id = inboxDeterministicId(sender, "app-added", item.sourceItemId);
  if (!id.ok) throw new Error("invalid app-added source id");
  const dial = await transport.dial(device);
  if (!dial.ok) return "silent";
  const { stream } = dial;
  try {
    const frames = stream.frames()[Symbol.asyncIterator]();
    await stream.send(encodeWire({ type: "hello", v: 1, nodeId: transport.self,
      capabilities: { browse: "knock", features: { [INBOX_FEATURE]: INBOX_VERSION } } }));
    const first = await frames.next();
    if (first.done || decodeWire(first.value)?.type !== "hello-ok") return "silent";
    await stream.send(encodeWire({ type: "haruspex:relay-items", v: 1, items: [{
      id: id.value, kind: INBOX_ITEM_KIND, payload: base64url(canonicalJson(inboxDeliveryToWire(item))),
    }] }));
    const response = await frames.next();
    const reply = response.done ? undefined : decodeWire(response.value);
    return reply === undefined ? "silent" : reply.type === "haruspex:relay-taken" ? "taken" :
      reply.type === "error" ? reply.code : reply;
  } finally {
    stream.close();
  }
}

/** profile ext namespaces as "name:version", sorted and comma-joined, for compact expectations. */
export const extVersions = (ext: Readonly<Record<string, { v: number } | number>> = {}) =>
  Object.entries(ext).map(([namespace, value]) => `${namespace}:${typeof value === "number" ? value : value.v}`).sort().join(",");
