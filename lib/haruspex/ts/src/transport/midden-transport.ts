import type { PeerKey } from "../identity/foundation/types.js";
import { logger } from "../log.js";
import { acceptMiddenStream, MiddenStreamError, openMiddenStream } from "./midden-stream.js";
import type { MiddenNodeLike, MiddenStream } from "./midden-stream.js";
import { nodeIdFromPeerKey, peerKeyFromNodeId } from "./node-key.js";
import type { DialError, Stream, Transport, TransportStatus } from "./ports.js";

const log = logger("transport.midden");

export interface MiddenTransport extends Transport {
  /** incoming streams rejected because their node id has no unambiguous mapping. */
  readonly unmappableNodeIds: number;
}

export interface MiddenTransportOptions {
  node: MiddenNodeLike & { node_id(): string };
  self: PeerKey;
  book?: { lookup(peer: PeerKey): string | undefined };
  alpn?: string;
  maxMessageBytes?: number;
}

function asStream(stream: MiddenStream): Stream {
  return {
    send: frame => stream.send(frame),
    async *frames() {
      for (;;) {
        const frame = await stream.receive();
        if (frame === null) return;
        yield frame;
      }
    },
    close: () => stream.close(),
    closeStale: () => stream.closeStale(),
  };
}

function dialError(error: unknown): DialError {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof MiddenStreamError && error.cause instanceof Error && error.cause.name === "MiddenPoolBusy") {
    return { kind: "busy", detail };
  }
  const kind = /timed?\s*out|timeout/i.test(detail) ? "timeout"
    : /refused/i.test(detail) ? "refused" : "unreachable";
  return { kind, detail };
}

/**
 * the transport proves the remote holds the node key; the device key is that key, so
 * `from` needs no further proof. other schemes are refused until the table or signed
 * bind strategy supports them. register the ALPN in `extra_alpns` and give this transport
 * exclusive use of `accept()`. after cancel, a pending accept closes its stream unless
 * a replacement handler has been registered.
 */
export function createMiddenTransport(options: MiddenTransportOptions): MiddenTransport {
  const { node, self, book, maxMessageBytes } = options;
  const alpn = options.alpn ?? "haruspex/1";
  const selfNodeId = nodeIdFromPeerKey(self);
  if (selfNodeId === undefined) throw new Error("unsupported device key");
  if (node.node_id() !== selfNodeId) throw new Error("device key does not match node key");
  if (maxMessageBytes !== undefined && (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 0)) {
    throw new Error("invalid maximum message size");
  }

  let unmappableNodeIds = 0;
  let registration: { handler: Parameters<Transport["onStream"]>[0] } | undefined;
  let accepting = false;
  let ended = false;
  let closing: Promise<void> | undefined;
  let status: TransportStatus = "connecting";
  const statusListeners = new Set<(status: TransportStatus) => void>();

  function setStatus(next: TransportStatus): void {
    if (status === next) return;
    status = next;
    for (const listener of statusListeners) listener(next);
  }

  async function acceptLoop(): Promise<void> {
    log.debug("accept-start", "accepting streams");
    try {
      while (registration && !ended) {
        const stream = await acceptMiddenStream(node, options);
        if (stream === null) {
          ended = true;
          break;
        }
        const registered = registration;
        if (!registered || stream.alpn !== alpn) {
          stream.close();
          continue;
        }
        const from = peerKeyFromNodeId(stream.peerNodeId);
        if (from === undefined) {
          log.warn("peer-unmappable", "stream peer refused", { reason: "invalid" });
          unmappableNodeIds++;
          stream.close();
          continue;
        }
        void Promise.resolve().then(() => {
          if (registration !== registered) {
            stream.close();
            return;
          }
          return registered.handler(from, asStream(stream));
        }).catch(_error => {
          stream.close();
          log.error("stream-handler", "stream handler failed", { peer: stream.peerNodeId.slice(0, 8) });
        });
      }
    } catch (_error) {
      if (!ended) log.error("stream-accept", "stream accept failed");
      ended = true;
    } finally {
      accepting = false;
      setStatus(ended || !registration ? "offline" : "connecting");
    }
  }

  function startAccepting(): void {
    if (accepting || ended) return;
    accepting = true;
    setStatus("online");
    void acceptLoop();
  }

  function shutdown(): Promise<void> {
    if (closing) return closing;
    ended = true;
    registration = undefined;
    setStatus("offline");
    if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
    closing = (async () => {
      try {
        await node.shutdown?.();
      } finally {
        node.free?.();
      }
    })();
    return closing;
  }

  function onPageHide(event: PageTransitionEvent): void {
    if (event.persisted) return;
    void shutdown().catch(() => log.error("shutdown-failed", "midden shutdown failed"));
  }

  if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide);

  return {
    self,
    get unmappableNodeIds() { return unmappableNodeIds; },
    status: () => status,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    async dial(to) {
      log.debug("dial-start", "dialing peer");
      const nodeId = nodeIdFromPeerKey(to);
      if (nodeId === undefined) {
        log.warn("dial-invalid", "peer dial refused", { reason: "invalid" });
        return { ok: false, error: { kind: "refused", detail: "unsupported peer key" } };
      }
      const peer = nodeId.slice(0, 8);
      try {
        if (ended) return { ok: false, error: { kind: "refused", detail: "midden transport has closed" } };
        const stream = await openMiddenStream(node, book?.lookup(to) ?? nodeId, alpn, options);
        if (ended) {
          stream.close();
          return { ok: false, error: { kind: "refused", detail: "midden transport has closed" } };
        }
        if (stream.alpn !== alpn || peerKeyFromNodeId(stream.peerNodeId) !== to) {
          log.warn("dial-mismatch", "peer dial refused", { reason: "invalid", peer });
          stream.close();
          return { ok: false, error: { kind: "refused", detail: "remote node key or ALPN does not match" } };
        }
        return { ok: true, stream: asStream(stream) };
      } catch (error) {
        log.warn("dial-failed", "peer dial failed", { reason: "failed", peer });
        return { ok: false, error: dialError(error) };
      }
    },
    onStream(next) {
      if (registration) throw new Error("midden transport already has a stream handler");
      if (ended) throw new Error("midden accept loop has ended");
      const current = { handler: next };
      registration = current;
      startAccepting();
      if (accepting) setStatus("online");
      return () => {
        if (registration === current) {
          registration = undefined;
          setStatus("offline");
        }
      };
    },
    shutdown,
  };
}
