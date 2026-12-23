// the receiving boundary for releases: one check before the core handles anything a peer sends.
// a hello is always answered so the peer learns our release; everything else from a refused
// release is dropped, counted, and answered with an `update_required` error where one applies.

import type { PeerKey } from "../../../identity/index.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext } from "../context.js";
import { encodeWire } from "../relay/session.js";

/** what passes whatever the verdict: the handshake, own-device history and replies. */
const UNGATED: ReadonlySet<string> = new Set(["hello", "hello-ok", "haruspex:device-ops", "error"]);

/** true when `from`'s release refuses the operation `what`; the caller drops it. */
export async function refuses(
  ctx: CoreContext, from: PeerKey, what: string, stream: Stream, quiet: boolean, item: string | null = null,
): Promise<boolean> {
  const verdict = ctx.versions.refusal(from);
  if (verdict === undefined || UNGATED.has(what)) return false;
  if (quiet) return true;
  const release = verdict.kind === "update-required" ? `a release below ${verdict.min}` : "a peer that reports no release";
  ctx.emergent("version_refused", `a ${what} from ${release} was refused`, from, item);
  if (verdict.kind === "update-required" && ctx.reachability !== "nobody") {
    // best effort: a sender that already closed its stream learns the minimum from our hello-ok.
    try {
      await stream.send(encodeWire({ type: "error", v: 1, code: "update_required", message: verdict.min }));
    } catch {
      // the stream is closed.
    }
  }
  return true;
}
