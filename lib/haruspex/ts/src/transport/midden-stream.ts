/**
 * a thin wrapper over midden's raw bidirectional streams. haruspex never
 * imports midden, so the node and stream types here are structural; sends
 * and receives are serialized because midden rejects overlapping calls on
 * one half.
 */

/** the part of a midden `BiStream` this wrapper uses. */
export interface MiddenStreamLike {
  peer_node_id(): string;
  alpn(): string;
  write_message(data: Uint8Array): Promise<void>;
  /** resolves to null when the peer finished the stream cleanly. */
  read_message(): Promise<Uint8Array | null>;
  close(): void;
  close_stale?(): void;
}

/** the part of a midden `MiddenNode` this wrapper uses. */
export interface MiddenNodeLike {
  open_bi(peerAddr: string, alpn: string): Promise<MiddenStreamLike>;
  /** resolves to null when the node's endpoint was closed. */
  accept(): Promise<MiddenStreamLike | null>;
  shutdown?(): Promise<void>;
  free?(): void;
}

/** our own ceiling per message (16 MiB); midden itself rejects reads above 256 MiB. */
export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export type MiddenStreamErrorCode =
  | "dial_failed"
  | "accept_failed"
  | "too_large"
  | "closed"
  | "read_failed"
  | "write_failed";

export class MiddenStreamError extends Error {
  readonly code: MiddenStreamErrorCode;

  constructor(code: MiddenStreamErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MiddenStreamError";
    this.code = code;
  }
}

export interface MiddenStreamOptions {
  /** ceiling for one message in either direction. default `DEFAULT_MAX_MESSAGE_BYTES`. */
  maxMessageBytes?: number;
}

export interface MiddenStream {
  /** the remote node id from the tls handshake. */
  readonly peerNodeId: string;
  readonly alpn: string;
  /** sends one length-prefixed message. calls are queued and run one at a time, in call order. */
  send(payload: Uint8Array): Promise<void>;
  /** receives one message; null when the peer finished the stream. calls are queued the same way. */
  receive(): Promise<Uint8Array | null>;
  /** closes the stream; idempotent. later `send` and `receive` reject with code `closed`. */
  close(): void;
  closeStale(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function streamError(code: MiddenStreamErrorCode, message: string, cause?: unknown): MiddenStreamError {
  return new MiddenStreamError(code, message, cause === undefined ? undefined : { cause });
}

function wrapStream(stream: MiddenStreamLike, options?: MiddenStreamOptions): MiddenStream {
  const maxMessageBytes = options?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const peerNodeId = stream.peer_node_id();
  const alpn = stream.alpn();
  let closed = false;
  let sendChain: Promise<void> = Promise.resolve();
  let receiveChain: Promise<void> = Promise.resolve();

  function close(stale = false) {
    if (closed) return;
    closed = true;
    try {
      if (stale && stream.close_stale) stream.close_stale();
      else stream.close();
    } catch {
      // closing is best-effort
    }
  }

  return {
    peerNodeId,
    alpn,
    send(payload) {
      if (closed) return Promise.reject(streamError("closed", "stream is closed"));
      if (payload.byteLength > maxMessageBytes) {
        return Promise.reject(streamError("too_large", "message exceeds maximum size"));
      }

      const operation = sendChain.then(async () => {
        try {
          await stream.write_message(payload);
        } catch (error) {
          throw streamError("write_failed", errorMessage(error), error);
        }
      });
      sendChain = operation.then(() => undefined, () => undefined);
      return operation;
    },
    receive() {
      if (closed) return Promise.reject(streamError("closed", "stream is closed"));

      const operation = receiveChain.then(async () => {
        let message: unknown;
        try {
          message = await stream.read_message();
        } catch (error) {
          throw streamError("read_failed", errorMessage(error), error);
        }

        if (message === null || message === undefined) return null;
        if (!(message instanceof Uint8Array)) {
          throw streamError("read_failed", "unexpected message type");
        }
        if (message.byteLength > maxMessageBytes) {
          throw streamError("too_large", "message exceeds maximum size");
        }
        return message;
      });
      receiveChain = operation.then(() => undefined, () => undefined);
      return operation;
    },
    close: () => close(),
    closeStale: () => close(true),
  };
}

/** dials `peerAddr` (a 64-hex node id or an endpoint json) on `alpn`. rejects with `dial_failed`. */
export async function openMiddenStream(
  node: MiddenNodeLike,
  peerAddr: string,
  alpn: string,
  options?: MiddenStreamOptions,
): Promise<MiddenStream> {
  let stream: MiddenStreamLike;
  try {
    stream = await node.open_bi(peerAddr, alpn);
  } catch (error) {
    throw streamError("dial_failed", errorMessage(error), error);
  }
  return wrapStream(stream, options);
}

/** waits for the next incoming stream on any non-blobs alpn; null when the endpoint closed. rejects with `accept_failed`. */
export async function acceptMiddenStream(
  node: MiddenNodeLike,
  options?: MiddenStreamOptions,
): Promise<MiddenStream | null> {
  let stream: MiddenStreamLike | null;
  try {
    stream = await node.accept();
  } catch (error) {
    throw streamError("accept_failed", errorMessage(error), error);
  }
  return stream === null ? null : wrapStream(stream, options);
}
