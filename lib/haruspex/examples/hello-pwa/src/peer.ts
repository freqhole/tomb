import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { openWebBootstrap, type Peer } from "@freqhole/haruspex/peer";

const bootstrap = openWebBootstrap({
  appName: "hello-pwa",
  policy: { reachability: "friends", presence: "friends" },
  async middenFactory(secretKey) {
    const options = new MiddenNodeOptions();
    if (secretKey) options.secret_key = secretKey;
    options.extra_alpns = ["haruspex/1"];
    return MiddenNode.create_with_options(options);
  },
});

export async function openPeer(): Promise<Peer> {
  await bootstrap.open();
  if (bootstrap.state().phase === "empty") {
    await bootstrap.createIdentity({ name: "hello-pwa" });
  }
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("hello-pwa could not open");
  return state.peer;
}
