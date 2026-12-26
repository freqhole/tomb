import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { openWebBootstrap } from "@freqhole/haruspex/peer";

// 1. store uses IndexedDB for persistent runs.
// 2. generate creates the local secret key after name confirmation.
// 3. transport startup follows the first local snapshot.
// 4. exclusive uses navigator.locks to serialize identity creation across tabs.
export const bootstrap = openWebBootstrap({
  appName: "hello-pwa",
  policy: { reachability: "friends", presence: "friends" },
  async middenFactory(secretKey) {
    const options = new MiddenNodeOptions();
    if (secretKey) options.secret_key = secretKey;
    options.extra_alpns = ["haruspex/1"];
    return MiddenNode.create_with_options(options);
  },
});
