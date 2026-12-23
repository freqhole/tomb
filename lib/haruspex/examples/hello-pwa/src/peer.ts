import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { openWebBootstrap } from "@freqhole/haruspex/peer";

// 1. store uses IndexedDB for persistent runs and memory for a cast seed.
// 2. generate creates the midden node and secret key after name confirmation.
// 3. start runs the existing peer assembly steps with that saved key.
// 4. exclusive uses navigator.locks to serialize identity creation across tabs.
export const bootstrap = openWebBootstrap({
  appName: "hello-pwa",
  seed: import.meta.env.VITE_HELLO_NAME || undefined,
  policy: { reachability: "friends", presence: "friends" },
  async middenFactory(secretKey) {
    const options = new MiddenNodeOptions();
    if (secretKey) options.secret_key = secretKey;
    options.extra_alpns = ["haruspex/1"];
    return MiddenNode.create_with_options(options);
  },
});
