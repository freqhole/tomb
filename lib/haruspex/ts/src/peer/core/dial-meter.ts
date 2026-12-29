import type { PeerKey } from "../../identity/index.js";
import { logger, shortId } from "../../log.js";
import type { Clock } from "../ports.js";

const log = logger("peer.core.dial");

export class DialMeter {
  private readonly counts = new Map<PeerKey, number>();
  private minute = 0;

  constructor(private readonly clock: Clock) {}

  record(identity: PeerKey): void {
    const minute = Math.floor(this.clock.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.counts.clear();
    }
    const attempts = (this.counts.get(identity) ?? 0) + 1;
    this.counts.set(identity, attempts);
    log.info("count", "connection attempts to this friend this minute", { peer: shortId(identity), attempt: attempts });
  }
}
