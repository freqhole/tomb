import { createRemoteBootstrap } from "../../../../ts/src/peer/bootstrap/remote.js";
import { shellChannel } from "../../shell/bridge.js";

export function startPeer() {
  if (!shellChannel) throw new Error("necropolis needs a desktop or development bridge");
  return createRemoteBootstrap(shellChannel);
}
