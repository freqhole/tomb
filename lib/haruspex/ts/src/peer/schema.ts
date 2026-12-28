import { z } from "zod";
import { peerKeyInput } from "../identity/foundation/schema.js";
import type { PeerKey } from "../identity/foundation/types.js";
import { appRelaySchema } from "../inbox/schema.js";

export function bridgePeerKey(text: string): PeerKey {
  const parsed = peerKeyInput.safeParse(text);
  if (!parsed.success) throw new Error(`the bridge sent an invalid peer key: ${text}`);
  return parsed.data;
}

export const bridgeAppRelaySchema = appRelaySchema.extend({
  key: z.string().transform(bridgePeerKey),
});
