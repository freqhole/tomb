import { negotiate, type Agreed, type FeatureMap } from "../features.js";
import { CoreMessageSchema } from "../messages.js";
import type { RegisteredFriendzMessage } from "../codec.js";
import { parseAgent, type AgentInfo } from "../../version/agent.js";

export interface StreamNegotiation {
  epoch: number;
  remoteOffer?: FeatureMap;
  localOffer?: FeatureMap;
  agreed?: Agreed;
  /** the valid agent in the peer's latest hello or hello-ok on this stream. */
  agent?: AgentInfo;
}

export function observeIncomingHandshake<M extends { type: string }>(
  state: StreamNegotiation,
  peerId: string,
  matches: boolean,
  message: RegisteredFriendzMessage<M>,
): void {
  if (message.kind !== "core") return;
  const body = message.message;
  if (body.type !== "hello" && body.type !== "hello-ok") return;
  const localOffer = state.localOffer;
  state.epoch++;
  state.agreed = undefined;
  state.localOffer = undefined;
  state.remoteOffer = undefined;
  state.agent = undefined;
  const parsed = CoreMessageSchema.safeParse(body);
  if (!parsed.success || (parsed.data.type !== "hello" && parsed.data.type !== "hello-ok")) return;
  const hello = parsed.data;
  if (!matches || hello.nodeId !== peerId || hello.v !== 1) return;
  state.agent = parseAgent(hello.capabilities.agent);
  if (hello.type === "hello") {
    state.remoteOffer = hello.capabilities.features ?? {};
  } else if (localOffer) {
    state.agreed = negotiate(localOffer, hello.capabilities.features);
  }
}
