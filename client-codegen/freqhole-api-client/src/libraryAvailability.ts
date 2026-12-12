import { Channel, invoke } from "@tauri-apps/api/core";
import type { CloseReason } from "./codegen/schema.js";

export class LibraryAvailabilityStreamClosed extends Error {
  constructor(public readonly reason: CloseReason) {
    super(`library availability stream closed: ${reason.kind}`);
    this.name = "LibraryAvailabilityStreamClosed";
  }
}

type AvailabilityFrame =
  | { kind: "revision"; revision: string }
  | { kind: "closed"; reason: CloseReason };

export async function* charnelLibraryAvailability(
  targetPeer: string | undefined,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (signal?.aborted) return;
  let revision: string | undefined;
  let reason: CloseReason | undefined;
  let wake: (() => void) | undefined;
  const channel = new Channel<AvailabilityFrame>();
  channel.onmessage = (frame) => {
    if (signal?.aborted) return;
    if (frame.kind === "revision") revision = frame.revision;
    else reason = frame.reason;
    wake?.();
  };
  const onAbort = () => wake?.();
  signal?.addEventListener("abort", onAbort, { once: true });
  let sessionId: string | undefined;
  try {
    sessionId = await invoke<string>("library_availability_subscribe", {
      targetPeer,
      events: channel,
    });
    while (!signal?.aborted) {
      if (revision !== undefined) {
        const next = revision;
        revision = undefined;
        yield next;
      } else if (reason) {
        if (reason.kind === "client_unsubscribed") return;
        throw new LibraryAvailabilityStreamClosed(reason);
      } else {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (sessionId) {
      await invoke("library_availability_unsubscribe", { sessionId });
    }
  }
}
