// FriendzClient: the presence engine for the unified friendz protocol -
// per-peer send streams, heartbeats, and online/offline tracking. the
// transport is an injected structural type (BiStreamLike/MiddenNodeLike),
// matching the shape of midden's own wasm-exported bidirectional stream
// api - this subpath never imports midden itself.

import {
  encodeMessageWithRegistry,
  decodeMessageWithRegistry,
  type FriendzMessage,
  type RegisteredFriendzMessage,
} from "../codec.js";
import { decodeMessageWithGossip, encodeRawGossipDigest } from "../gossip.js";
import { negotiate, type Agreed } from "../features.js";
import type { AgentInfo } from "../../version/agent.js";
import { CoreMessageSchema, type CoreMessage, type KindEntry } from "../messages.js";
import { validateAdditionalKinds } from "../registry.js";
import { observeIncomingHandshake, type StreamNegotiation } from "./stream-context.js";
import {
  buildUnsupportedReply,
  type UnsupportedMessage,
} from "../tolerant.js";

/** how often to send heartbeat pings to known peers (ms). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/** time after last heartbeat before marking a peer offline (ms). */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 90_000;

/**
 * the structural surface this subpath needs from a bidirectional byte
 * stream to one peer - matches midden's wasm-exported `BiStream`.
 * `read_message`/`write_message` are already message-boundary-framed by
 * the underlying transport, so the codec's unframed encodeMessage/
 * decodeMessage are what this client uses over a BiStreamLike (the
 * length-delimited FrameReader in codec.ts is for transports without that
 * built-in framing).
 */
export interface BiStreamLike {
  peer_node_id(): string;
  alpn(): string;
  write_message(data: Uint8Array): Promise<void>;
  read_message(): Promise<Uint8Array | null>;
  close(): void;
}

/** the structural surface this subpath needs from a p2p node to open streams. */
export interface MiddenNodeLike {
  node_id(): string;
  open_bi(peerAddr: string, alpn: string): Promise<BiStreamLike>;
}

export interface FriendzClientOptions<M extends { type: string } = never> {
  /** resolves to the node used to open outbound streams. */
  getNode: () => Promise<MiddenNodeLike>;
  /** the alpn to open outbound streams on. default "freqhole-friendz/1". */
  alpn?: string;
  localNodeId: string;
  localUsername: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** additional non-namespaced kinds accepted on this client's streams. */
  additionalKinds?: readonly KindEntry<M>[];
  /** called for decoded messages except those rejected by an additional handler. */
  onMessage?: (message: RegisteredFriendzMessage<M>, fromNodeId: string) => void;
  /** receives validated raw digests after unsupported entries have been removed. */
  onRawGossipDigest?: (digest: Record<string, unknown>, fromNodeId: string) => void;
  /** receives per-stream facts, not proof of a relayed origin. the host must
   * authenticate the transport, resolve its peer key and verify origin and authorization. */
  onGossipStreamContext?: (context: GossipStreamContext) => void;
  /** called when a peer transitions from offline/unknown to online. */
  onPeerBecameOnline?: (nodeId: string) => void;
  /** called when a peer times out or announces going offline. */
  onPeerWentOffline?: (nodeId: string) => void;
  /** called when a received message's bytes fail to decode. never throws. */
  onDecodeError?: (error: unknown, fromNodeId: string) => void;
  /** called when an additional kind's handler fails. */
  onHandlerError?: (error: unknown, fromNodeId: string) => void;
  /** called for every unsupported message; firstOccurrence marks a new peer/type pair. */
  onUnsupported?: (event: UnsupportedEvent) => void;
  /** called once for each decoded digest that dropped unsupported entries. */
  onDroppedEntries?: (event: DroppedEntriesEvent) => void;
}

export interface GossipStreamContext {
  peerNodeId: string;
  /** absent without a completed handshake on this stream; otherwise a snapshot. */
  agreed: Agreed | undefined;
  /** the valid agent in the peer's latest handshake on this stream; self-reported, never authority. */
  agent: AgentInfo | undefined;
  payloadBytes: number;
  digest: Record<string, unknown>;
}

export interface UnsupportedEvent {
  peerNodeId: string;
  unsupported: UnsupportedMessage;
  firstOccurrence: boolean;
}

export interface UnsupportedCount {
  peerNodeId: string;
  messageType: string;
  count: number;
}

export interface DroppedEntriesEvent {
  peerNodeId: string;
  messageType: "gossip-digest";
  droppedEntries: number;
}

export interface FriendzClient<M extends { type: string } = never> {
  /** send a message to a peer, opening a stream if one isn't already open. */
  sendMessage(peerNodeId: string, message: RegisteredFriendzMessage<M>): Promise<void>;
  /** hand an accepted inbound stream to the client - starts its read loop. */
  handleIncomingStream(stream: BiStreamLike): void;
  /** start the periodic heartbeat. getPeerNodeIds is re-read each tick. */
  startHeartbeat(getPeerNodeIds: () => string[]): void;
  /** stop the periodic heartbeat. */
  stopHeartbeat(): void;
  /** fire-and-forget an offline-announcement to every currently-online peer. */
  announceOffline(): void;
  /** is this peer considered online (a heartbeat arrived within the timeout)? */
  isOnline(nodeId: string): boolean;
  /** every peer node id currently considered online. */
  getOnlinePeers(): string[];
  /** counts for tracked unsupported peer/type pairs. */
  unsupportedCounts(): UnsupportedCount[];
  /** all unsupported messages received, including untracked pairs. */
  unsupportedTotal(): number;
  /** counts of dropped digest entries for tracked peer/type pairs. */
  droppedEntryCounts(): UnsupportedCount[];
  /** subscribe to online/offline transitions. returns an unsubscribe function. */
  onOnlineChange(handler: () => void): () => void;
  /** close every open stream, stop timers, release listeners. */
  destroy(): void;
}

export interface FriendzClientWithRawGossip<M extends { type: string } = never>
  extends FriendzClient<M> {
  /** send a validated raw digest while retaining unknown fields. */
  sendRawGossipDigest(peerNodeId: string, digest: unknown): Promise<void>;
}

function coreMessage(message: CoreMessage): FriendzMessage {
  return { kind: "core", message };
}

function heartbeatMessage(nodeId: string, username: string): FriendzMessage {
  return coreMessage({ type: "heartbeat", v: 1, nodeId, username });
}

function offlineAnnouncementMessage(nodeId: string): FriendzMessage {
  return coreMessage({ type: "offline-announcement", v: 1, nodeId });
}

/** create a FriendzClient bound to the given transport + identity. */
export function createFriendzClient<M extends { type: string } = never>(
  options: FriendzClientOptions<M>,
): FriendzClientWithRawGossip<M> {
  const additionalKinds = options.additionalKinds ?? [];
  validateAdditionalKinds(additionalKinds);
  const alpn = options.alpn ?? "freqhole-friendz/1";
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;

  const streams = new Map<string, BiStreamLike>();
  const negotiations = new WeakMap<BiStreamLike, StreamNegotiation>();
  const pendingConnections = new Map<string, Promise<BiStreamLike>>();
  const lastSeen = new Map<string, number>();
  const unsupportedByPair = new Map<string, UnsupportedCount>();
  const droppedByPair = new Map<string, UnsupportedCount>();
  const onlineChangeListeners = new Set<() => void>();

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;
  let unsupportedTotal = 0;

  function pairKey(peerId: string, messageType: string): string {
    return `${peerId}\u0000${messageType}`;
  }

  function recordCount(
    counts: Map<string, UnsupportedCount>,
    peerId: string,
    messageType: string,
    increment: number,
  ): boolean {
    const key = pairKey(peerId, messageType);
    const existing = counts.get(key);
    if (existing) {
      existing.count += increment;
      return false;
    }
    if (counts.size >= 1024) return false;
    counts.set(key, { peerNodeId: peerId, messageType, count: increment });
    return true;
  }

  function emitOnlineChange(): void {
    for (const handler of onlineChangeListeners) handler();
  }

  function markOnline(nodeId: string): void {
    const wasOnline = isOnline(nodeId);
    lastSeen.set(nodeId, Date.now());
    emitOnlineChange();
    if (!wasOnline) options.onPeerBecameOnline?.(nodeId);
  }

  function markOffline(nodeId: string): void {
    if (!lastSeen.has(nodeId)) return;
    lastSeen.delete(nodeId);
    emitOnlineChange();
    options.onPeerWentOffline?.(nodeId);
  }

  function isOnline(nodeId: string): boolean {
    const seenAt = lastSeen.get(nodeId);
    if (seenAt === undefined) return false;
    return Date.now() - seenAt < heartbeatTimeoutMs;
  }

  function getOnlinePeers(): string[] {
    const now = Date.now();
    const online: string[] = [];
    for (const [nodeId, seenAt] of lastSeen) {
      if (now - seenAt < heartbeatTimeoutMs) online.push(nodeId);
    }
    return online;
  }

  function negotiation(stream: BiStreamLike): StreamNegotiation {
    let state = negotiations.get(stream);
    if (!state) {
      state = { epoch: 0 };
      negotiations.set(stream, state);
    }
    return state;
  }

  function matchesStream(peerId: string, stream: BiStreamLike): boolean {
    return peerId.length > 0 && streams.get(peerId) === stream &&
      stream.peer_node_id() === peerId && stream.alpn() === alpn;
  }

  async function readLoop(peerId: string, stream: BiStreamLike): Promise<void> {
    try {
      while (!destroyed) {
        const data = await stream.read_message();
        if (!data) break;
        try {
          const decoded = options.onRawGossipDigest || options.onGossipStreamContext
            ? decodeMessageWithGossip(data, additionalKinds)
            : { outcome: decodeMessageWithRegistry(data, additionalKinds), rawDigest: undefined };
          const { outcome, rawDigest } = decoded;
          if (outcome.kind === "unsupported") {
            if (outcome.unsupported.messageType === "hello" ||
                outcome.unsupported.messageType === "hello-ok") {
              negotiations.delete(stream);
            }
            unsupportedTotal += 1;
            const firstOccurrence = recordCount(
              unsupportedByPair,
              peerId,
              outcome.unsupported.messageType,
              1,
            );
            options.onUnsupported?.({
              peerNodeId: peerId,
              unsupported: outcome.unsupported,
              firstOccurrence,
            });
            const reply = buildUnsupportedReply(outcome.unsupported, additionalKinds);
            if (reply) {
              try {
                await stream.write_message(encodeMessageWithRegistry<M>(
                  { kind: "core", message: reply },
                  additionalKinds,
                ));
              } catch {
                // unsupported replies are best-effort.
              }
            }
            continue;
          }
          const message = outcome.message;
          observeIncomingHandshake(negotiation(stream), peerId, matchesStream(peerId, stream), message);
          const streamAgreed = negotiation(stream).agreed;
          const streamAgent = negotiation(stream).agent;
          if (outcome.droppedEntries && outcome.droppedEntries > 0) {
            recordCount(droppedByPair, peerId, "gossip-digest", outcome.droppedEntries);
            options.onDroppedEntries?.({
              peerNodeId: peerId,
              messageType: "gossip-digest",
              droppedEntries: outcome.droppedEntries,
            });
          }
          if (message.kind === "core" && message.message.type === "heartbeat") {
            markOnline(peerId);
          }
          if (message.kind === "core" && message.message.type === "offline-announcement" &&
              "nodeId" in message.message && typeof message.message.nodeId === "string") {
            markOffline(message.message.nodeId);
          }
          if (message.kind === "core") {
            const handler = additionalKinds.find((kind) => kind.ty === message.message.type)?.handle;
            if (handler) {
              try {
                await handler(message.message as M, peerId);
              } catch (error) {
                (options.onHandlerError ?? options.onDecodeError)?.(error, peerId);
                continue;
              }
            }
          }
          options.onMessage?.(message, peerId);
          if (rawDigest && options.onGossipStreamContext && matchesStream(peerId, stream)) {
            options.onGossipStreamContext({
              peerNodeId: peerId,
              agreed: streamAgreed,
              agent: streamAgent,
              payloadBytes: data.byteLength,
              digest: JSON.parse(JSON.stringify(rawDigest)) as Record<string, unknown>,
            });
          }
          if (rawDigest) options.onRawGossipDigest?.(rawDigest, peerId);
        } catch (err) {
          options.onDecodeError?.(err, peerId);
        }
      }
    } catch {
      // the stream errored (peer gone, transport reset). if it was replaced
      // by a newer stream already, that's expected - not this peer going
      // offline, just a reconnect racing this loop's own close.
      const wasReplaced = streams.get(peerId) !== stream;
      if (!destroyed && !wasReplaced) markOffline(peerId);
    } finally {
      if (streams.get(peerId) === stream) streams.delete(peerId);
      // release the underlying transport handle every time this loop ends,
      // whether from clean eof or an error - otherwise the native/wasm side
      // never hears about it (nothing else calls close() on this exact
      // instance once it's no longer the map's current entry), leaking one
      // stream handle per dropped/reconnected peer for as long as the
      // process runs. safe to call even if already closed (e.g. replaced by
      // handleIncomingStream, which already closed this same instance).
      stream.close();
    }
  }

  async function openStream(peerNodeId: string): Promise<BiStreamLike> {
    const node = await options.getNode();
    const stream = await node.open_bi(peerNodeId, alpn);
    streams.set(peerNodeId, stream);
    void readLoop(peerNodeId, stream);
    return stream;
  }

  async function getOrOpenStream(peerNodeId: string): Promise<BiStreamLike> {
    const existing = streams.get(peerNodeId);
    if (existing) return existing;

    let pending = pendingConnections.get(peerNodeId);
    if (!pending) {
      pending = openStream(peerNodeId);
      pendingConnections.set(peerNodeId, pending);
    }
    try {
      return await pending;
    } finally {
      pendingConnections.delete(peerNodeId);
    }
  }

  async function sendMessage(
    peerNodeId: string,
    message: RegisteredFriendzMessage<M>,
  ): Promise<void> {
    const stream = await getOrOpenStream(peerNodeId);
    const bytes = encodeMessageWithRegistry(message, additionalKinds);
    const isHello = message.kind === "core" &&
      (message.message.type === "hello" || message.message.type === "hello-ok");
    const decoded = isHello ? decodeMessageWithRegistry(bytes, additionalKinds) : undefined;
    const parsed = decoded?.kind === "message" && decoded.message.kind === "core"
      ? CoreMessageSchema.safeParse(decoded.message.message)
      : undefined;
    const body = parsed?.success && (parsed.data.type === "hello" || parsed.data.type === "hello-ok")
      ? parsed.data : undefined;
    const state = negotiation(stream);
    const remoteOffer = state.remoteOffer;
    let epoch = state.epoch;
    if (isHello) {
      epoch = ++state.epoch;
      state.agreed = undefined;
      state.localOffer = undefined;
      if (body?.type !== "hello-ok") {
        state.remoteOffer = undefined;
        state.agent = undefined;
      }
    }
    await stream.write_message(bytes);
    if (!isHello || negotiations.get(stream) !== state || state.epoch !== epoch ||
        !matchesStream(peerNodeId, stream) || !body ||
        body.nodeId !== options.localNodeId || body.v !== 1) return;
    if (body.type === "hello") {
      state.localOffer = body.capabilities.features ?? {};
    } else if (body.type === "hello-ok" && remoteOffer && state.remoteOffer === remoteOffer) {
      state.remoteOffer = undefined;
      state.agreed = negotiate(body.capabilities.features, remoteOffer);
    }
  }

  async function sendRawGossipDigest(peerNodeId: string, digest: unknown): Promise<void> {
    const bytes = encodeRawGossipDigest(digest);
    const stream = await getOrOpenStream(peerNodeId);
    await stream.write_message(bytes);
  }

  function handleIncomingStream(stream: BiStreamLike): void {
    const peerId = stream.peer_node_id();
    const existing = streams.get(peerId);
    if (existing) existing.close();
    streams.set(peerId, stream);
    void readLoop(peerId, stream);
  }

  function startHeartbeat(getPeerNodeIds: () => string[]): void {
    stopHeartbeat();

    const tick = async (peerIds: string[]) => {
      const msg = heartbeatMessage(options.localNodeId, options.localUsername);
      for (const peerId of peerIds) {
        try {
          await sendMessage(peerId, msg);
        } catch {
          // unreachable this tick - the next heartbeat (or an explicit
          // reconnect) will retry; nothing to recover here.
        }
        const seenAt = lastSeen.get(peerId);
        if (seenAt !== undefined && Date.now() - seenAt >= heartbeatTimeoutMs) {
          markOffline(peerId);
        }
      }
    };

    void tick(getPeerNodeIds());
    heartbeatTimer = setInterval(() => {
      void tick(getPeerNodeIds());
    }, heartbeatIntervalMs);
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function announceOffline(): void {
    const msg = offlineAnnouncementMessage(options.localNodeId);
    for (const peerId of getOnlinePeers()) {
      sendMessage(peerId, msg).catch(() => {
        // fire-and-forget - we're shutting down.
      });
    }
  }

  function onOnlineChange(handler: () => void): () => void {
    onlineChangeListeners.add(handler);
    return () => onlineChangeListeners.delete(handler);
  }

  function destroy(): void {
    destroyed = true;
    stopHeartbeat();
    for (const [, stream] of streams) stream.close();
    streams.clear();
    pendingConnections.clear();
    lastSeen.clear();
    unsupportedByPair.clear();
    droppedByPair.clear();
    unsupportedTotal = 0;
    onlineChangeListeners.clear();
  }

  return {
    sendMessage,
    sendRawGossipDigest,
    handleIncomingStream,
    startHeartbeat,
    stopHeartbeat,
    announceOffline,
    isOnline,
    getOnlinePeers,
    unsupportedCounts: () => Array.from(unsupportedByPair.values(), (value) => ({ ...value })),
    unsupportedTotal: () => unsupportedTotal,
    droppedEntryCounts: () => Array.from(droppedByPair.values(), (value) => ({ ...value })),
    onOnlineChange,
    destroy,
  };
}
