// WASM transport for P2P connections via midden
//
// uses midden's MiddenNode to make API requests to peer nodes.
// blobs are cached in Cache API for audio playback.

import type {
  BlobData,
  BlobFetchOptions,
  Transport,
  TransportResponse,
  UploadMetadata,
} from "./transport.js";
import { snapshotJobEventsViaRequest } from "./transport.js";
import type { CloseReason, EventFilter, JobEvent, JobStateSnapshot } from "./codegen/schema.js";
import type { RadioQueueEvent, RadioQueueEventFilter } from "./codegen/schema.js";
import { JobEventsStreamClosed, RadioQueueEventsStreamClosed } from "./CharnelLocalTransport.js";
import { LibraryAvailabilityStreamClosed } from "./libraryAvailability.js";
import { CloseReasonSchema } from "./codegen/schema.js";

/**
 * interface matching midden's BlobResult WASM class
 */
export interface BlobResultLike {
  data(): Uint8Array;
  size(): number;
  content_type(): string | undefined;
}

/**
 * interface matching midden's BiStream WASM class. used for raw
 * bi-directional streams over arbitrary ALPNs (e.g. freqhole-events/1).
 */
export interface BiStreamLike {
  peer_node_id(): string;
  alpn(): string;
  write_line(line: string): Promise<void>;
  read_line(): Promise<string | null>;
  // length-prefixed framing (unused here, but matches the wasm class)
  write_message?(data: Uint8Array): Promise<void>;
  read_message?(): Promise<Uint8Array | null>;
  // raw byte primitives - used by cenotaph's freqhole/1 api router and
  // the freqhole-player/1 pairing/control handler's write_raw_and_finish
  // response framing (see @freqhole/cenotaph's control/apiRouter.ts).
  read_to_end(max_size: number): Promise<Uint8Array | null>;
  write_raw_and_finish(data: Uint8Array): Promise<void>;
  close(): void;
}

/**
 * interface matching midden's MiddenNode WASM class
 * use this type when you don't want to import midden directly
 */
export interface MiddenNodeLike {
  node_id(): string;
  // full endpoint address JSON (node_id + relay url + any direct addrs) -
  // lets a dialer skip pkarr/DNS discovery, which otherwise races on a
  // freshly-booted identity (the connecting peer may 404 the pkarr lookup
  // before it's ever published). optional: not every MiddenNodeLike impl
  // (e.g. spume's charnel/tauri stub) has a real iroh endpoint to report.
  node_addr?(): string;
  secret_key(): Uint8Array;
  api_request(
    peer_addr: string,
    method: string,
    path: string,
    body?: string | null,
  ): Promise<{ status: number; body: string }>;
  // legacy unverified blob fetch - removed from midden, kept for compat
  fetch_blob?(peer_addr: string, blob_id: string): Promise<BlobResultLike>;
  // optional
  fetch_blob_with_progress?(
    peer_addr: string,
    blob_id: string,
    on_progress: (received: number, total: number) => void,
  ): Promise<BlobResultLike>;
  // fetch server image (public, no auth required) - optional
  // returns HelloImageResult (properties: data, content_type) not BlobResultLike (methods)
  fetch_hello_image?(
    peer_addr: string,
  ): Promise<{ data: Uint8Array; content_type: string | undefined }>;
  // import bytes into local iroh-blobs store, returns blake3 hash (64 hex chars)
  // keeps a TempTag so GC won't collect it until release_blob is called
  import_blob?(data: Uint8Array): Promise<string>;
  // chunked counterpart of import_blob - the wasm boundary never sees the
  // whole payload at once (see lib/midden's ImportSession doc comment).
  // push() is backpressured (resolves once the chunk is queued); finish()
  // completes the import and returns the blake3 hash, pinned the same way
  // import_blob's result is (until release_blob is called).
  start_import?(): {
    push(chunk: Uint8Array): Promise<void>;
    finish(): Promise<string>;
    abort(): void;
  };
  // release a blob's TempTag, allowing GC
  release_blob?(blake3_hash: string): void;
  // start background accept loop for incoming iroh-blobs connections
  // must be called once for remote peers to pull blobs from this node
  start_blob_server?(): void;
  // download blob with iroh-blobs verified streaming - optional
  download_verified?(peer_addr: string, blake3_hash: string): Promise<Uint8Array>;
  // download blob with automatic ensure + retry - optional
  download_verified_with_ensure?(peer_addr: string, blake3_hash: string): Promise<Uint8Array>;
  // download blob DIRECTLY into this node's own local store, never
  // returning bytes to JS - see
  // `download_verified_to_store_with_ensure`'s doc comment in
  // lib/midden/src/lib.rs. use instead of download_verified_with_ensure
  // whenever the caller only needs the blob to become locally servable.
  download_verified_to_store_with_ensure?(peer_addr: string, blake3_hash: string): Promise<void>;
  // download blob by ID with on-demand blake3 computation - optional
  // returns [Uint8Array, string] but typed as any[] for wasm-bindgen compatibility
  download_verified_by_id?(peer_addr: string, blob_id: string): Promise<any[]>;
  // same as download_verified_by_id but reports incremental progress -
  // on_progress receives a fraction in [0, 1]. returns [Uint8Array, string].
  download_verified_by_id_progress?(
    peer_addr: string,
    blob_id: string,
    total_size: number,
    on_progress: (fraction: number) => void,
  ): Promise<any[]>;
  // download blob and stream chunks via callback - preferred for large files
  // on_chunk receives (chunk: Uint8Array, offset: number)
  // on_progress receives (fraction: number) in [0, 1]
  // returns total bytes streamed
  download_verified_streaming?(
    peer_addr: string,
    blake3_hash: string,
    total_size: number,
    on_chunk: (chunk: Uint8Array, offset: number) => void,
    on_progress: (fraction: number) => void,
  ): Promise<number>;
  download_verified_streaming_with_ensure?(
    peer_addr: string,
    blake3_hash: string,
    total_size: number,
    on_chunk: (chunk: Uint8Array, offset: number) => void,
    on_progress: (fraction: number) => void,
  ): Promise<number>;
  // dispatch a freqhole-admin/1 ALPN command to a peer.
  // returns the grimoire response envelope `{ success, message, data, errors }`.
  // `args` is a json-encoded string (use "null" for commands with no payload).
  proxy_admin?(peer_addr: string, command: string, args: string): Promise<unknown>;
  // tune into a freqhole radio broadcaster (freqhole-radio/1 ALPN).
  // resume_hint, when provided, is a pre-serialized JSON object matching
  // grimoire's `ResumeHint` (`{"kind":"song"|"video","item_id":"...",
  // "position_seconds":12.3}`) - only honored server-side when the
  // broadcaster happens to be idle at the moment this tune arrives (see
  // `TuneMessage::resume_hint`'s doc comment for the full picture).
  // callbacks:
  //   on_hello(json: string)   — HelloMessage as JSON, fires once on connect
  //   on_meta(json: string)    — MetaMessage as JSON, fires on each track change
  //   on_chunk(seq, isInit, bytes) — fMP4 audio chunk
  // returns a handle whose `.leave()` closes the connection and stops audio.
  tune_radio?(
    peer_addr: string,
    station_id: string | undefined,
    resume_hint: string | undefined,
    on_hello: (json: string) => void,
    on_meta: (json: string) => void,
    on_chunk: (seq: number, is_init: boolean, bytes: Uint8Array) => void,
  ): Promise<RadioHandleLike>;
  // open a raw bi-directional stream on an arbitrary ALPN. used for
  // job events (freqhole-events/1) and other custom protocols.
  open_bi?(peer_addr: string, alpn: string): Promise<BiStreamLike>;
  // accept the next incoming connection on any registered ALPN (blocks
  // until one arrives; resolves null once the endpoint is closed). used
  // by @freqhole/cenotaph's startAcceptLoop to drive spume's own
  // remote-playback accept mode - see docs/cenotaph-migration-plan.md
  // phase 1. optional because charnel's CharnelTransport has no wasm
  // accept-loop equivalent (yet).
  accept?(): Promise<BiStreamLike | null>;
  // snapshot of this node's own OUTGOING blob transfers currently in
  // flight (this node serving a blob to a peer) - see
  // docs/transfer-unification-plan.md phase 1 (bucket A). does NOT cover
  // incoming/download transfers - iroh-blobs only instruments the serving
  // side; downloads are tracked via the on_progress callbacks the
  // download_verified_* methods above already take.
  get_active_transfers?(): Promise<ActiveTransferLike[]>;
  // pause every in-flight DOWNLOAD of this blake3 hash (no effect on
  // outgoing/serving transfers - only the puller can pace a pull).
  // the partial stays pinned in the local store; resuming just means
  // calling a download_verified_* method again with the same hash.
  // returns how many downloads were flagged (0 = none in flight).
  download_cancel_by_blake3?(blake3_hash: string): Promise<number>;
  // pin a hash against gc (keep a paused partial download alive).
  protect_blob?(blake3_hash: string): Promise<void>;
  // remove a gc pin added by protect_blob or a cancelled download.
  unprotect_blob?(blake3_hash: string): Promise<void>;
}

/**
 * one outgoing blob transfer in flight, as returned by
 * `get_active_transfers()` - see `ActiveTransfer` in reliquary's
 * `gate.rs` / `WorkerActiveTransfer` in reliquary's worker contract.
 */
export interface ActiveTransferLike {
  peerId: string;
  blake3: string;
  bytesSent: number;
  totalSize: number;
}

/**
 * resume hint passed to `tune_radio`/`radio_tune`/`radio_tune_local` when
 * resuming a radio session after an explicit pause - mirrors grimoire's
 * `ResumeHint` (`TuneMessage::resume_hint`). only ever honored server-side
 * when the broadcaster happens to be idle at the moment the tune arrives;
 * ignored otherwise (the listener just joins wherever the station
 * already is, same as any other tune).
 */
export interface RadioResumeHint {
  kind: "song" | "video";
  item_id: string;
  /** best-effort track position, used only when the exact chunk below
   *  can't be resolved by the broadcaster. */
  position_seconds: number;
  /** init seq of the track playing at pause time. */
  init_seq?: number;
  /** seq of the media chunk playing at pause time. */
  seq?: number;
  /** how far into that chunk playback was. */
  offset_ms?: number;
}

/**
 * handle returned from tune_radio. dropping or calling leave() closes
 * the iroh connection and stops the audio + meta callbacks.
 */
export interface RadioHandleLike {
  leave(): void;
}

/**
 * progress callback for blob fetching
 * @param received - bytes received so far
 * @param total - total bytes expected (0 if unknown)
 */
export type BlobProgressCallback = (received: number, total: number) => void;

// unified cache for all remote blobs (HTTP + P2P) - default if no custom cache name provided
const DEFAULT_CACHE_NAME = "freqhole-blobs-v1";

// retry ladder for a request that fails at the connection/stream level
// (e.g. "read error: connection lost") - mirrors playerPairingClient.ts's
// DIAL_RETRY_DELAYS_MS for the same underlying reason: a freshly-dialed
// p2p connection can still be settling and drop an early request even
// though the peer is genuinely reachable. short and small on purpose -
// this guards a single request, not a whole cold-dial handshake.
const REQUEST_RETRY_DELAYS_MS = [150, 400];

/**
 * decode base64 string to Uint8Array
 * handles both standard and URL-safe base64 encoding
 */
function base64ToBytes(base64: string): Uint8Array {
  // convert URL-safe base64 to standard base64
  let standardBase64 = base64.replace(/-/g, "+").replace(/_/g, "/");
  // add padding if needed
  const padLen = (4 - (standardBase64.length % 4)) % 4;
  standardBase64 += "=".repeat(padLen);

  const binaryString = atob(standardBase64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

// webkitgtk (linux) requires HTTP/HTTPS URLs for Cache API keys.
// wrap bare blobIds with a synthetic URL prefix.
// must match CharnelTransport's cacheKey format for consistency.
function cacheKey(blobId: string): string {
  return `https://blob.local/${blobId}`;
}

/**
 * error thrown by request()/upload methods when a midden/wasm call
 * fails. mirrors sendToRemote.ts's `EnvelopeError` shape (and
 * CharnelTransport.ts's `TransportError`) so callers can consistently
 * check `.errorType` regardless of which transport produced the failure.
 */
export class TransportError extends Error {
  readonly errorType?: string;
  /** the original error this was derived from, if any (see uploadViaIrohBlobs). */
  readonly cause?: unknown;
  /**
   * per-step breakdown for a multi-step fallback chain (e.g. `fetchBlob`'s
   * verified-download -> api-request -> on-demand-blake3 -> legacy
   * fetch_blob sequence). populated only by call sites that actually fall
   * through multiple attempts before failing.
   */
  readonly attempts?: Array<{ step: string; reason: string }>;
  constructor(
    message: string,
    opts?: {
      errorType?: string;
      cause?: unknown;
      attempts?: Array<{ step: string; reason: string }>;
    },
  ) {
    super(message);
    this.name = "TransportError";
    this.errorType = opts?.errorType;
    this.cause = opts?.cause;
    this.attempts = opts?.attempts;
  }
}

/**
 * extract a best-effort `error_type` out of a caught midden/wasm
 * rejection. these are sometimes a plain string, sometimes an `Error`,
 * and (once the rust side lands the convention - see
 * docs/error-handling-tasks.md track P0-D) sometimes a short
 * machine-parseable prefix like `"file_not_found: could not open file"`,
 * or a JSON-encoded structured error body forwarded from a remote peer's
 * response. this parses either shape, falling back to the raw message
 * when neither is present - never matches on natural-language message
 * text (the prefix regex only matches a single snake_case token
 * immediately before the colon, so an ordinary sentence like "failed to
 * open file: permission denied" is left alone).
 */
// P2P `ApiRequest` messages are read in one shot on the remote peer and
// capped by that peer's configured `federation.max_message_size_mb`
// (10 MB by default - see grimoire/src/config.rs). the base64 fallback
// (used here when a blob-pull upload path isn't available for this
// route, e.g. video uploads today) embeds the whole file directly in
// that message, inflated ~4/3 by base64 plus a small JSON envelope. we
// don't know the actual remote's configured cap, so this is a
// conservative pre-flight check against the documented default with
// headroom for that overhead - it exists purely to fail fast with a
// clear message instead of a raw mid-transfer "stream too long"/generic
// "network error".
const MAX_BASE64_UPLOAD_BYTES = 7 * 1024 * 1024;

function uploadTooLargeError(file: File, path: string): TransportError {
  const mb = (file.size / (1024 * 1024)).toFixed(1);
  const limitMb = (MAX_BASE64_UPLOAD_BYTES / (1024 * 1024)).toFixed(0);
  const kind = path.includes("/video") ? "video uploads" : "uploads of this size";
  return new TransportError(
    `this file is ${mb} MB, too large to upload over this P2P connection (roughly ${limitMb} MB limit) - large ${kind} aren't fully supported over P2P yet`,
    { errorType: "upload_too_large_for_transport" },
  );
}

function extractErrorType(err: unknown): { message: string; errorType?: string } {
  const message = err instanceof Error ? err.message : String(err);
  const trimmed = message.trim();

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const firstError =
        Array.isArray(parsed.errors) && parsed.errors.length > 0
          ? (parsed.errors[0] as Record<string, unknown>)
          : undefined;
      const errorType =
        (typeof firstError?.error_type === "string" && firstError.error_type) ||
        (typeof parsed.error_type === "string" && parsed.error_type) ||
        undefined;
      if (errorType) {
        const detail =
          (typeof firstError?.detail === "string" && firstError.detail) ||
          (typeof parsed.message === "string" && parsed.message) ||
          message;
        return { message: detail, errorType };
      }
    } catch {
      // not valid json, fall through to prefix-token parsing below
    }
  }

  const prefixMatch = /^([a-z][a-z0-9_]*):\s*(.+)$/s.exec(message);
  if (prefixMatch) {
    return { message: prefixMatch[2], errorType: prefixMatch[1] };
  }

  return { message };
}

/**
 * WASM transport - uses midden for P2P connections
 *
 * usage:
 * ```typescript
 * import { MiddenNode } from "midden";
 * import { WasmTransport, createClient } from "freqhole-api-client";
 *
 * const node = await MiddenNode.create();
 * const transport = new WasmTransport(node, peerNodeId);
 * const client = createClient(transport);
 * ```
 */
function objectUrlFor({ data, contentType }: BlobData): string {
  const arrayBuffer = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as ArrayBuffer;
  return URL.createObjectURL(new Blob([arrayBuffer], { type: contentType }));
}

export class WasmTransport implements Transport {
  private readonly cacheName: string;

  constructor(
    private readonly node: MiddenNodeLike,
    private readonly peerAddr: string, // node_id or full endpoint JSON
    cacheName?: string, // optional custom cache name for per-remote caching
  ) {
    this.cacheName = cacheName ?? DEFAULT_CACHE_NAME;
  }

  /**
   * get our local node's ID
   */
  get localNodeId(): string {
    return this.node.node_id();
  }

  /**
   * get the peer address this transport connects to
   */
  get remotePeerAddr(): string {
    return this.peerAddr;
  }

  async request(method: string, path: string, body?: string): Promise<TransportResponse> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= REQUEST_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const result = await this.node.api_request(this.peerAddr, method, path, body ?? null);
        if (result.status < 200 || result.status >= 300) {
          // TEMP DEBUG - remove once sync-to-local wiring bug is found
          console.log(`[debug/WasmTransport] ${method} ${path} non-2xx body:`, result.body);
        }
        return {
          status: result.status,
          body: result.body,
        };
      } catch (e) {
        lastErr = e;
        // any exception here is a connection/stream-level failure (a real
        // HTTP-ish response, even non-2xx, resolves normally above) - a
        // freshly-dialed p2p peer's connection can still be settling (NAT
        // traversal/relay handoff) and drop an early request with "read
        // error: connection lost" even though the peer itself is fine, as
        // seen live pushing a queued song to a just-paired player. retrying
        // a few times with a short delay (same ladder shape as
        // playerPairingClient.ts's cold-dial retry) instead of failing
        // the whole resolve immediately.
        if (attempt < REQUEST_RETRY_DELAYS_MS.length) {
          console.warn(
            `[WasmTransport] ${method} ${path} attempt ${attempt + 1} failed, retrying:`,
            e,
          );
          await new Promise((resolve) => setTimeout(resolve, REQUEST_RETRY_DELAYS_MS[attempt]));
          continue;
        }
      }
    }
    const { message, errorType } = extractErrorType(lastErr);
    console.warn(`[WasmTransport] P2P request failed: ${message}`);
    throw new TransportError(`connection failed: ${message}`, { errorType });
  }

  async upload(
    path: string,
    formData: FormData,
    onProgress?: (loaded: number, total: number) => void,
    metadata?: UploadMetadata,
  ): Promise<TransportResponse> {
    const file = formData.get("file") as File | null;
    if (!file) {
      return {
        status: 400,
        body: JSON.stringify({
          success: false,
          message: "no file provided",
          errors: [
            {
              error_type: "bad_request",
              title: "bad request",
              detail: "no file provided",
            },
          ],
        }),
      };
    }

    // music and video uploads both go through the iroh-blobs pull model if
    // available - chunked/verified streaming, no base64/raw-bytes framing.
    const blobPullPaths = ["/api/upload/music", "/api/upload/video"];
    if (blobPullPaths.includes(path) && this.node.import_blob) {
      return this.uploadViaIrohBlobs(path, file, onProgress, metadata);
    }

    // fallback: base64 encode and send via api_request (works for image uploads)
    return this.uploadViaBase64(path, file, metadata);
  }

  /**
   * upload via iroh-blobs pull model:
   * 1. import file bytes into local iroh-blobs store (returns blake3 hash)
   * 2. tell remote peer the hash via `${path}-by-blake3` (e.g. /api/upload/music-by-blake3)
   * 3. remote peer pulls the blob from us via iroh-blobs verified streaming
   * 4. release the TempTag so local GC can reclaim the blob
   *
   * streams the file into `start_import()`'s chunked `ImportSession` in
   * bounded slices (mirrors `CharnelTransport.uploadMediaViaBytes`'s same
   * chunk size) instead of reading the whole file into one buffer via
   * `file.arrayBuffer()` - this is a direct wasm-bindgen call (`push`
   * takes a `Uint8Array` straight through, no JSON/IPC boundary to cross),
   * so there's no base64 involved at any point, unlike the tauri-IPC
   * chunked path. this also yields real per-chunk progress, previously
   * unavailable here (a single opaque `import_blob(wholeBytes)` call had
   * nothing to report between start and finish). falls back to the old
   * whole-buffer `import_blob` call only if this node build predates
   * `start_import` (progress-less in that case, matching prior behavior).
   */
  private async uploadViaIrohBlobs(
    path: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    metadata?: UploadMetadata,
  ): Promise<TransportResponse> {
    // ~4MB per chunk - same size CharnelTransport's tauri IPC chunking
    // uses, though the reason differs (there it bounds IPC payload size;
    // here it just bounds how much of the file is held at once).
    const CHUNK_SIZE = 4 * 1024 * 1024;
    try {
      const hash = await (async () => {
        if (!this.node.start_import) {
          // old node build - no chunked import session available.
          return this.node.import_blob!(new Uint8Array(await file.arrayBuffer()));
        }
        const session = this.node.start_import();
        try {
          for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
            const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
            const chunk = new Uint8Array(await slice.arrayBuffer());
            await session.push(chunk);
            onProgress?.(Math.min(offset + chunk.byteLength, file.size), file.size);
          }
          return await session.finish();
        } catch (err) {
          session.abort();
          throw err;
        }
      })();

      try {
        const body: Record<string, unknown> = {
          blake3: hash,
          filename: file.name,
          size: file.size,
          ...metadata,
        };

        const response = await this.request("POST", `${path}-by-blake3`, JSON.stringify(body));
        return response;
      } finally {
        // release TempTag so local GC can reclaim the blob
        this.node.release_blob?.(hash);
      }
    } catch (error) {
      console.error("[WasmTransport] upload failed:", error);
      // preserve the original error (structure, stack, any extra
      // properties) via `cause` rather than flattening it into a plain
      // string - only the message/error_type get normalized here.
      const { message, errorType } = extractErrorType(error);
      throw new TransportError(`upload failed: ${message}`, { errorType, cause: error });
    }
  }

  /**
   * fallback upload via base64 encoding
   * used for image uploads (which work via offal dispatch) and when
   * iroh-blobs import_blob is not available
   */
  private async uploadViaBase64(
    path: string,
    file: File,
    metadata?: UploadMetadata,
  ): Promise<TransportResponse> {
    if (path === "/api/upload/music" || path === "/api/upload/video") {
      console.warn(
        `[WasmTransport] falling back to base64 upload for ${path} (import_blob not available)`,
      );
    }

    if (file.size > MAX_BASE64_UPLOAD_BYTES) {
      throw uploadTooLargeError(file, path);
    }

    const arrayBuffer = await file.arrayBuffer();
    const base64 = btoa(
      new Uint8Array(arrayBuffer).reduce((data, byte) => data + String.fromCharCode(byte), ""),
    );

    const body: Record<string, unknown> = {
      data: base64,
      filename: file.name,
      ...metadata,
    };

    // send via api_request — routes through offal dispatch on the remote peer
    return this.request("POST", path, JSON.stringify(body));
  }

  /** write fetched bytes into the Cache API, unless the caller opted out.
   * centralized so every fallback-chain step in `fetchBlob` shares one
   * definition of the cache policy. */
  private async storeInCache(
    cache: Cache,
    blobId: string,
    data: Uint8Array,
    contentType: string,
    opts?: BlobFetchOptions,
  ): Promise<void> {
    if (opts?.cache === "skip") return;
    const arrayBuffer = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer;
    const response = new Response(arrayBuffer, {
      headers: { "Content-Type": contentType },
    });
    await cache.put(cacheKey(blobId), response);
  }

  async fetchBlob(blobId: string, blake3?: string, opts?: BlobFetchOptions): Promise<BlobData> {
    // check Cache API first
    const cache = await caches.open(this.cacheName);
    const cached = await cache.match(cacheKey(blobId));

    if (cached) {
      const data = new Uint8Array(await cached.arrayBuffer());
      const contentType = cached.headers.get("Content-Type") || "application/octet-stream";
      return { data, contentType };
    }

    // per-step failure breakdown, attached to the final thrown error so a
    // bug report/log has the full fallback-chain picture, not just the
    // last step's message.
    const attempts: Array<{ step: string; reason: string }> = [];

    // if blake3 is provided, try iroh-blobs verified download
    // prefer download_verified_with_ensure (handles on-demand loading)
    // fall back to download_verified if that's not available
    if (blake3) {
      const downloadFn = this.node.download_verified_with_ensure ?? this.node.download_verified;

      if (downloadFn) {
        try {
          const data = await downloadFn.call(this.node, this.peerAddr, blake3);
          const contentType = "audio/mpeg"; // iroh-blobs doesn't track content type, assume audio

          await this.storeInCache(cache, blobId, data, contentType, opts);

          return { data, contentType };
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          attempts.push({ step: "verified_download", reason: errorMessage });
          console.warn(`[WasmTransport] verified download failed, falling back: ${errorMessage}`);
          // fall through to api fetch
        }
      }
    }

    // no blake3 (or verified download failed) — try api_request to get blob data
    // this is the primary path for images (waveforms, thumbnails) stored in the database
    try {
      const result = await this.node.api_request(
        this.peerAddr,
        "GET",
        `/api/blobs/${blobId}/data`,
        null,
      );
      if (result.status === 200) {
        const parsed = JSON.parse(result.body);
        if (parsed.success && parsed.data?.data) {
          const data = base64ToBytes(parsed.data.data);
          const contentType = parsed.data.mime || "application/octet-stream";

          await this.storeInCache(cache, blobId, data, contentType, opts);

          return { data, contentType };
        }
        attempts.push({
          step: "api_request",
          reason: `unexpected response shape (status ${result.status})`,
        });
      } else {
        attempts.push({ step: "api_request", reason: `http ${result.status}` });
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      attempts.push({ step: "api_request", reason: errorMessage });
      console.warn(`[WasmTransport] api blob data request failed, falling back: ${errorMessage}`);
    }

    // fallback: try on-demand blake3 computation + verified download via iroh-blobs
    if (!blake3 && this.node.download_verified_by_id) {
      try {
        const result = await this.node.download_verified_by_id(this.peerAddr, blobId);
        const data = result[0] as Uint8Array;
        // result[1] is the computed blake3 hash
        const contentType = "application/octet-stream";

        await this.storeInCache(cache, blobId, data, contentType, opts);

        return { data, contentType };
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        attempts.push({ step: "on_demand_blake3", reason: errorMessage });
        console.warn(
          `[WasmTransport] on-demand verified download failed, falling back: ${errorMessage}`,
        );
        // fall through to legacy fetch_blob
      }
    }

    // fetch from peer using legacy protocol (if available)
    if (this.node.fetch_blob) {
      try {
        const result = await this.node.fetch_blob(this.peerAddr, blobId);
        const data = result.data();
        const contentType = result.content_type() ?? "application/octet-stream";

        await this.storeInCache(cache, blobId, data, contentType, opts);

        return { data, contentType };
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        attempts.push({ step: "legacy_fetch_blob", reason: errorMessage });
        console.warn(`[WasmTransport] P2P fetch_blob failed: ${errorMessage}`);
        throw new TransportError(`P2P fetch_blob failed: ${errorMessage}`, { attempts });
      }
    }

    throw new TransportError(
      "no download method available for this blob (no blake3 hash and no legacy fetch_blob)",
      { attempts },
    );
  }

  /**
   * fetch a blob with progress callback
   * @param blobId - the blob ID to fetch
   * @param onProgress - callback with (received, total) bytes
   * @param blake3 - optional blake3 hash for verified streaming via iroh-blobs
   * @param totalBytes - optional known total size; if provided, used as the
   *   `total` argument to onProgress so the UI can render an accurate 0-100%
   *   progress bar (the underlying iroh-blobs stream does not always report
   *   total size before bytes start flowing)
   * @param mimeType - optional content type. midden's streaming path doesn't
   *   surface the source mime, so callers should pass it when known
   *   (e.g. song.mime_type). defaults to audio/mpeg in the streaming branch
   *   and application/octet-stream in fallback branches.
   * @returns blob data with content type
   */
  async fetchBlobWithProgress(
    blobId: string,
    onProgress: BlobProgressCallback,
    blake3?: string,
    totalBytes?: number,
    mimeType?: string,
    opts?: BlobFetchOptions,
  ): Promise<BlobData> {
    // check Cache API first
    const cache = await caches.open(this.cacheName);
    const cached = await cache.match(cacheKey(blobId));

    if (cached) {
      const data = new Uint8Array(await cached.arrayBuffer());
      const contentType = cached.headers.get("Content-Type") || "application/octet-stream";
      // report 100% progress for cached blobs
      onProgress(data.length, data.length);
      return { data, contentType };
    }

    // per-step failure breakdown, attached to the final thrown error so a
    // bug report/log has the full fallback-chain picture, not just the
    // last step's message (see docs/error-handling-tasks.md track P0-E).
    const attempts: Array<{ step: string; reason: string }> = [];

    // if blake3 is provided, try iroh-blobs verified download
    // prefer streaming path (chunk-by-chunk into a Blob) for large files —
    // it avoids materializing the whole blob in wasm linear memory which
    // fails around 32MB+ with "encode error".
    if (blake3) {
      const streamingFn =
        this.node.download_verified_streaming_with_ensure ?? this.node.download_verified_streaming;

      if (streamingFn) {
        try {
          const chunks: Uint8Array[] = [];
          let totalReceived = 0;
          await streamingFn.call(
            this.node,
            this.peerAddr,
            blake3,
            totalBytes ?? 0,
            (chunk: Uint8Array, _offset: number) => {
              // chunk is a wasm-owned Uint8Array view — copy to detach
              const owned = new Uint8Array(chunk.length);
              owned.set(chunk);
              chunks.push(owned);
              totalReceived += owned.length;
              // when totalBytes is unknown, drive UI from chunk arrivals
              // (consumer treats received==total as indeterminate)
              if (!totalBytes || totalBytes <= 0) {
                onProgress(totalReceived, totalReceived);
              }
            },
            (fraction: number) => {
              // unified progress: midden reports fraction across both phases
              // (download = 0..0.5, read = 0.5..1.0). use as the source of
              // truth for the UI when totalBytes is known so we get a smooth
              // 0..100% even before chunks start flowing in the read phase.
              if (totalBytes && totalBytes > 0) {
                const received = Math.min(totalBytes, Math.floor(fraction * totalBytes));
                onProgress(received, totalBytes);
              }
            },
          );

          // concat chunks into a single Uint8Array. one allocation
          // sized exactly to totalReceived (vs the previous Blob → arrayBuffer
          // → Uint8Array round-trip which transiently held ~3x the bytes).
          const contentType = mimeType ?? "audio/mpeg";
          const data = new Uint8Array(totalReceived);
          let offset = 0;
          for (const c of chunks) {
            data.set(c, offset);
            offset += c.length;
          }
          chunks.length = 0; // free per-chunk refs early

          await this.storeInCache(cache, blobId, data, contentType, opts);

          return { data, contentType };
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          attempts.push({ step: "streaming_verified_download", reason: errorMessage });
          console.warn(
            `[WasmTransport] streaming verified download failed, trying non-streaming: ${errorMessage}`,
          );
          // fall through to non-streaming verified path
        }
      }

      const downloadFn = this.node.download_verified_with_ensure ?? this.node.download_verified;

      if (downloadFn) {
        try {
          const data = await downloadFn.call(this.node, this.peerAddr, blake3);
          const contentType = "audio/mpeg";

          // report 100% progress
          onProgress(data.length, data.length);

          await this.storeInCache(cache, blobId, data, contentType, opts);

          return { data, contentType };
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          attempts.push({ step: "verified_download", reason: errorMessage });
          console.warn(`[WasmTransport] verified download failed, falling back: ${errorMessage}`);
          // fall through to regular fetch_blob
        }
      }
    }

    // no blake3 (or verified download failed).
    // for audio blobs, prefer verified-by-id before the api_request `/data`
    // fallback because `/api/blobs/{id}/data` only works for DB-backed blobs
    // and file-backed media blobs would otherwise fail first, then fall back
    // anyway.
    // download_verified_by_id_progress always ships alongside plain
    // download_verified_by_id in the same midden build (both are generated
    // from the same wasm-bindgen pass) - there's no real scenario where
    // only the non-progress variant is available, so this only checks for
    // the progress-capable one. the plain variant has no progress hook at
    // all - calling it here would only ever report one 0->100% jump at
    // completion instead of the incremental updates a multi-second
    // download needs for a usable progress bar.
    if (!blake3 && this.node.download_verified_by_id_progress && mimeType?.startsWith("audio/")) {
      try {
        const result = await this.node.download_verified_by_id_progress(
          this.peerAddr,
          blobId,
          totalBytes ?? 0,
          (fraction: number) => {
            if (totalBytes && totalBytes > 0) {
              onProgress(Math.min(totalBytes, Math.floor(fraction * totalBytes)), totalBytes);
            }
          },
        );
        const data = result[0] as Uint8Array;
        const contentType = mimeType || "application/octet-stream";

        await this.storeInCache(cache, blobId, data, contentType, opts);

        return { data, contentType };
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        attempts.push({ step: "audio_verified_by_id", reason: errorMessage });
        console.warn(
          `[WasmTransport] audio verified-by-id failed, falling back to api_request: ${errorMessage}`,
        );
      }
    }

    // try api_request to get blob data
    let apiFailureReason: string | null = null;
    try {
      const result = await this.node.api_request(
        this.peerAddr,
        "GET",
        `/api/blobs/${blobId}/data`,
        null,
      );
      if (result.status === 200) {
        const parsed = JSON.parse(result.body);
        if (parsed.success && parsed.data?.data) {
          const data = base64ToBytes(parsed.data.data);
          const contentType = parsed.data.mime || "application/octet-stream";

          // report 100% progress
          onProgress(data.length, data.length);

          await this.storeInCache(cache, blobId, data, contentType, opts);

          return { data, contentType };
        }
        apiFailureReason = `success=false in api response body for blob ${blobId}`;
        attempts.push({ step: "api_request", reason: apiFailureReason });
        console.warn(`[WasmTransport] ${apiFailureReason}`);
      } else {
        apiFailureReason = `api request returned status ${result.status} for blob ${blobId}`;
        attempts.push({ step: "api_request", reason: apiFailureReason });
        console.warn(`[WasmTransport] ${apiFailureReason}`);
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      apiFailureReason = `api request threw: ${errorMessage}`;
      attempts.push({ step: "api_request", reason: apiFailureReason });
      console.warn(`[WasmTransport] api blob data request failed, falling back: ${errorMessage}`);
    }

    // fallback: try on-demand blake3 computation + verified download via iroh-blobs.
    // this matches fetchBlob() so callers using the progress path (radio
    // timeline playback) do not fail just because the API response omitted
    // blake3 for a song.
    if (!blake3 && this.node.download_verified_by_id_progress) {
      try {
        // see the audio-specific branch above for why only the progress
        // variant is checked for here.
        const result = await this.node.download_verified_by_id_progress(
          this.peerAddr,
          blobId,
          totalBytes ?? 0,
          (fraction: number) => {
            if (totalBytes && totalBytes > 0) {
              onProgress(Math.min(totalBytes, Math.floor(fraction * totalBytes)), totalBytes);
            }
          },
        );
        const data = result[0] as Uint8Array;
        const contentType = mimeType || "application/octet-stream";

        await this.storeInCache(cache, blobId, data, contentType, opts);

        return { data, contentType };
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        attempts.push({ step: "on_demand_blake3", reason: errorMessage });
        console.warn(`[WasmTransport] on-demand verified download failed: ${errorMessage}`);
      }
    }

    // fetch from peer using legacy protocol (if available)
    if (this.node.fetch_blob_with_progress || this.node.fetch_blob) {
      try {
        let result: BlobResultLike;
        if (this.node.fetch_blob_with_progress) {
          result = await this.node.fetch_blob_with_progress(this.peerAddr, blobId, onProgress);
        } else {
          // fallback to non-progress fetch
          result = await this.node.fetch_blob!(this.peerAddr, blobId);
        }
        const data = result.data();
        const contentType = result.content_type() ?? "application/octet-stream";

        await this.storeInCache(cache, blobId, data, contentType, opts);

        return { data, contentType };
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        attempts.push({ step: "legacy_fetch_blob", reason: errorMessage });
        console.warn(`[WasmTransport] P2P fetch_blob failed: ${errorMessage}`);
        throw new TransportError(`P2P fetch_blob failed: ${errorMessage}`, { attempts });
      }
    }

    throw new TransportError(
      `no download method available for blob ${blobId} ` +
        `(blake3=${blake3 ? "yes" : "no"}, ` +
        `api=${apiFailureReason ?? "not attempted"}, ` +
        `legacy_fetch_blob=${this.node.fetch_blob ? "available" : "missing"})`,
      { attempts },
    );
  }

  /**
   * get a fresh object URL for a blob (pass blake3 for verified download).
   * the caller owns the returned URL and revokes it when done.
   */
  async getBlobUrl(blobId: string, blake3?: string, opts?: BlobFetchOptions): Promise<string> {
    return objectUrlFor(await this.fetchBlob(blobId, blake3, opts));
  }

  /**
   * get a blob URL with progress callback
   * @param blobId - the blob ID to fetch
   * @param onProgress - callback with (received, total) bytes
   * @param blake3 - optional blake3 hash for verified streaming via iroh-blobs
   * @param totalBytes - optional known total size in bytes
   * @param mimeType - optional content type for the assembled blob
   * @returns fresh URL usable in <audio>/<img> src, owned by the caller
   */
  async getBlobUrlWithProgress(
    blobId: string,
    onProgress: BlobProgressCallback,
    blake3?: string,
    totalBytes?: number,
    mimeType?: string,
    opts?: BlobFetchOptions,
  ): Promise<string> {
    return objectUrlFor(
      await this.fetchBlobWithProgress(blobId, onProgress, blake3, totalBytes, mimeType, opts),
    );
  }

  /**
   * stream a blob's bytes straight to a caller-supplied sink, without ever
   * assembling the whole blob in one buffer here - see the `Transport`
   * interface doc comment for why this exists (docs/blob-transfer-opfs-
   * and-sha256-refactor-plan.md phase 2). only the verified iroh-blobs
   * path (blake3 required) is supported - callers without a blake3 should
   * use `getBlobUrlWithProgress`/`fetchBlob` instead, same as before.
   */
  async streamBlobToSink(
    blobId: string,
    onChunk: (chunk: Uint8Array, offset: number) => void | Promise<void>,
    onProgress: (received: number, total: number) => void,
    blake3?: string,
    totalBytes?: number,
    mimeType?: string,
  ): Promise<{ contentType: string; totalBytes: number }> {
    if (!blake3) {
      throw new TransportError(
        `streamBlobToSink requires a blake3 hash for verified streaming (blob ${blobId})`,
      );
    }
    const streamingFn =
      this.node.download_verified_streaming_with_ensure ?? this.node.download_verified_streaming;
    if (!streamingFn) {
      throw new TransportError(
        `streamBlobToSink: node has no streaming download method (blob ${blobId})`,
      );
    }

    let totalReceived = 0;
    // chunk delivery is fire-and-forget from the wasm side (see
    // download_verified_streaming_with_ensure's own doc comment) - queue
    // each onChunk call after the previous one finishes so a slow sink
    // (e.g. an OPFS write) applies real backpressure instead of racing
    // ahead of disk writes.
    let writeChain: Promise<void> = Promise.resolve();

    await streamingFn.call(
      this.node,
      this.peerAddr,
      blake3,
      totalBytes ?? 0,
      (chunk: Uint8Array, offset: number) => {
        // chunk is a wasm-owned Uint8Array view - copy to detach before
        // it's handed off across the write chain / a later tick.
        const owned = new Uint8Array(chunk.length);
        owned.set(chunk);
        totalReceived += owned.length;
        writeChain = writeChain.then(() => onChunk(owned, offset));
        if (!totalBytes || totalBytes <= 0) {
          onProgress(totalReceived, totalReceived);
        }
      },
      (fraction: number) => {
        if (totalBytes && totalBytes > 0) {
          const received = Math.min(totalBytes, Math.floor(fraction * totalBytes));
          onProgress(received, totalBytes);
        }
      },
    );
    await writeChain;

    return { contentType: mimeType ?? "application/octet-stream", totalBytes: totalReceived };
  }

  /**
   * fetch server image (public, no auth required)
   * used during "add remote" flow before user is authenticated
   * @returns blob data with content type, or null if method not available
   */
  async fetchHelloImage(): Promise<BlobData | null> {
    if (!this.node.fetch_hello_image) {
      console.warn("fetch_hello_image not available - midden rebuild required");
      return null;
    }

    const result = await this.node.fetch_hello_image(this.peerAddr);
    const data = result.data;
    const contentType = result.content_type ?? "image/png";

    return { data, contentType };
  }

  // -----------------------------------------------------------------
  // job events (freqhole-events/1 ALPN over midden bi-stream).
  //
  // snapshot opens a one-shot stream: subscribe, read snapshot, send
  // unsubscribe, close. subscribe opens a long-lived stream that yields
  // each Event frame. ndjson framing matches the rust EventsClientMsg/
  // EventsServerMsg wire format.
  //
  // if midden's `open_bi` is missing (older midden build), both methods
  // fall back to http snapshot / polling so callers don't need to
  // feature-detect.
  // -----------------------------------------------------------------

  async snapshotJobEvents(filter?: EventFilter): Promise<JobStateSnapshot[]> {
    if (!this.node.open_bi) {
      return snapshotJobEventsViaRequest(this, filter);
    }
    const stream = await this.node.open_bi(this.peerAddr, EVENTS_ALPN);
    try {
      const id = 1;
      await stream.write_line(JSON.stringify({ type: "subscribe", id, filter: filter ?? {} }));
      // first server frame is always Snapshot for this id
      const snapLine = await stream.read_line();
      if (snapLine === null) {
        throw new Error("snapshotJobEvents: stream closed before snapshot");
      }
      const frame = JSON.parse(snapLine) as EventsServerWire;
      if (frame.type !== "snapshot") {
        if (frame.type === "close") {
          throw new JobEventsStreamClosed(frame.reason);
        }
        throw new Error(`snapshotJobEvents: unexpected frame type ${frame.type}`);
      }
      // best-effort unsubscribe; ignore errors
      try {
        await stream.write_line(JSON.stringify({ type: "unsubscribe", id }));
      } catch {
        /* noop */
      }
      return frame.items;
    } finally {
      try {
        stream.close();
      } catch {
        /* noop */
      }
    }
  }

  subscribeJobEvents(filter?: EventFilter, signal?: AbortSignal): AsyncIterable<JobEvent> {
    if (!this.node.open_bi) {
      return wasmFallbackPollingIterable(this, filter, signal);
    }
    return wasmSubscribeJobEventsIterable(this.node, this.peerAddr, filter, signal);
  }

  async *subscribeLibraryAvailability(signal?: AbortSignal): AsyncGenerator<string> {
    if (signal?.aborted) return;
    if (!this.node.open_bi) throw new Error("midden does not support availability subscriptions");
    const stream = await this.node.open_bi(this.peerAddr, EVENTS_ALPN);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      stream.close();
    };
    signal?.addEventListener("abort", close, { once: true });
    try {
      if (signal?.aborted) return;
      await stream.write_line(JSON.stringify({ type: "subscribe_library_availability", id: 1 }));
      while (!signal?.aborted) {
        const line = await stream.read_line();
        if (line === null) throw new Error("library availability stream ended");
        const frame: unknown = JSON.parse(line);
        if (typeof frame !== "object" || frame === null) {
          throw new Error("invalid library availability frame");
        }
        if ("type" in frame && frame.type === "library_availability" &&
            "revision" in frame && typeof frame.revision === "string" && frame.revision.length > 0) {
          yield frame.revision;
        } else if ("type" in frame && frame.type === "close") {
          const parsed = CloseReasonSchema.parse("reason" in frame ? frame.reason : undefined);
          if (parsed.kind === "client_unsubscribed") return;
          throw new LibraryAvailabilityStreamClosed(parsed);
        } else {
          throw new Error("unexpected library availability frame");
        }
      }
    } finally {
      signal?.removeEventListener("abort", close);
      close();
    }
  }

  // -----------------------------------------------------------------
  // radio queue events (freqhole-events/1 ALPN over midden bi-stream).
  //
  // same shape as job events above - `SubscribeRadioQueue` instead of
  // `Subscribe`, `RadioQueueSnapshot`/`RadioQueueEvent` instead of
  // `Snapshot`/`Event`. falls back to the polling-diff iterator (not
  // `pollingJobEvents`) when midden lacks `open_bi`.
  // -----------------------------------------------------------------

  subscribeRadioQueueEvents(
    filter: RadioQueueEventFilter,
    signal?: AbortSignal,
  ): AsyncIterable<RadioQueueEvent> {
    if (!this.node.open_bi) {
      return wasmFallbackPollingRadioQueueIterable(this, filter, signal);
    }
    return wasmSubscribeRadioQueueEventsIterable(this.node, this.peerAddr, filter, signal);
  }
}

// fallback when midden lacks open_bi (older build): same polling iterator
// HttpTransport uses, lazily imported to avoid a hard cycle with transport.js.
async function* wasmFallbackPollingIterable(
  transport: Transport,
  filter: EventFilter | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<JobEvent, void, void> {
  const { pollingJobEvents } = await import("./transport.js");
  yield* pollingJobEvents(transport, filter, signal);
}

// fallback when midden lacks open_bi, for radio queue events - same
// precedent as `wasmFallbackPollingIterable` above.
async function* wasmFallbackPollingRadioQueueIterable(
  transport: Transport,
  filter: RadioQueueEventFilter,
  signal: AbortSignal | undefined,
): AsyncGenerator<RadioQueueEvent, void, void> {
  const { pollingRadioQueueEvents } = await import("./transport.js");
  yield* pollingRadioQueueEvents(transport, filter, signal);
}

// ---------------------------------------------------------------------
// wire types for the freqhole-events/1 ndjson protocol
// (mirrors grimoire/src/federation/transport/events_protocol.rs)
// ---------------------------------------------------------------------

const EVENTS_ALPN = "freqhole-events/1";

type EventsServerWire =
  | { type: "snapshot"; id: number; items: JobStateSnapshot[] }
  | { type: "event"; id: number; evt: JobEvent }
  | { type: "radio_queue_snapshot"; id: number; items: RadioQueuedRequestInfoWire[] }
  | { type: "radio_queue_event"; id: number; evt: RadioQueueEvent }
  | { type: "close"; id: number; reason: CloseReason };

// placeholder alias - `RadioQueueSnapshot`'s `items` field is unused by
// the subscribe iterator (snapshot frames are skipped, same as job
// events), so a structural `unknown`-ish shape is enough here without
// importing `RadioQueuedRequestInfo` just for this one unread field.
type RadioQueuedRequestInfoWire = unknown;

/**
 * async-iterable subscribe over a midden bi-stream. opens once, writes
 * one `subscribe`, reads `snapshot`+events, surfaces `close` as a
 * `JobEventsStreamClosed` error (except for `client_unsubscribed`).
 *
 * the snapshot itself is *not* yielded as an event — consumers that
 * want both should call `snapshotJobEvents()` separately. this matches
 * the contract `pollingJobEvents` / `charnelJobEventsIterable` follow.
 */
async function* wasmSubscribeJobEventsIterable(
  node: MiddenNodeLike,
  peerAddr: string,
  filter: EventFilter | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<JobEvent, void, void> {
  if (!node.open_bi) {
    throw new Error("midden node has no open_bi method (rebuild midden)");
  }
  const stream = await node.open_bi(peerAddr, EVENTS_ALPN);
  const id = 1;

  const onAbort = () => {
    // best-effort: write unsubscribe + close. errors are swallowed
    // because the stream may already be torn down.
    stream
      .write_line(JSON.stringify({ type: "unsubscribe", id }))
      .catch(() => {})
      .finally(() => {
        try {
          stream.close();
        } catch {
          /* noop */
        }
      });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await stream.write_line(JSON.stringify({ type: "subscribe", id, filter: filter ?? {} }));

    while (true) {
      if (signal?.aborted) return;
      const line = await stream.read_line();
      if (line === null) {
        // stream finished without an explicit close frame
        throw new JobEventsStreamClosed({ kind: "internal" } as CloseReason);
      }
      const frame = JSON.parse(line) as EventsServerWire;
      if (frame.type === "snapshot") {
        // server always sends snapshot first; we just skip it here
        continue;
      }
      if (frame.type === "event") {
        yield frame.evt;
        continue;
      }
      if (frame.type === "close") {
        const reasonKind = (frame.reason as { kind: string }).kind ?? "internal";
        if (reasonKind === "client_unsubscribed") return;
        throw new JobEventsStreamClosed(frame.reason);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      stream.close();
    } catch {
      /* noop */
    }
  }
}

/**
 * async-iterable subscribe over a midden bi-stream for radio-queue
 * events - same shape as `wasmSubscribeJobEventsIterable`, just with
 * `SubscribeRadioQueue`/`RadioQueueSnapshot`/`RadioQueueEvent` wire
 * messages instead of `Subscribe`/`Snapshot`/`Event`.
 */
async function* wasmSubscribeRadioQueueEventsIterable(
  node: MiddenNodeLike,
  peerAddr: string,
  filter: RadioQueueEventFilter,
  signal: AbortSignal | undefined,
): AsyncGenerator<RadioQueueEvent, void, void> {
  if (!node.open_bi) {
    throw new Error("midden node has no open_bi method (rebuild midden)");
  }
  const stream = await node.open_bi(peerAddr, EVENTS_ALPN);
  const id = 1;

  const onAbort = () => {
    stream
      .write_line(JSON.stringify({ type: "unsubscribe", id }))
      .catch(() => {})
      .finally(() => {
        try {
          stream.close();
        } catch {
          /* noop */
        }
      });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await stream.write_line(JSON.stringify({ type: "subscribe_radio_queue", id, filter }));

    while (true) {
      if (signal?.aborted) return;
      const line = await stream.read_line();
      if (line === null) {
        throw new RadioQueueEventsStreamClosed({ kind: "internal" } as CloseReason);
      }
      const frame = JSON.parse(line) as EventsServerWire;
      if (frame.type === "radio_queue_snapshot") {
        // server always sends the snapshot first; we just skip it here
        // (same contract as job events' `snapshot`).
        continue;
      }
      if (frame.type === "radio_queue_event") {
        yield frame.evt;
        continue;
      }
      if (frame.type === "close") {
        const reasonKind = (frame.reason as { kind: string }).kind ?? "internal";
        if (reasonKind === "client_unsubscribed") return;
        throw new RadioQueueEventsStreamClosed(frame.reason);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      stream.close();
    } catch {
      /* noop */
    }
  }
}
