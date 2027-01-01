import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { openWebBootstrap } from "../../../../ts/src/peer/bootstrap/web.js";
import { castSeed } from "../../../../ts/src/testing/world/seed.js";

export function startPeer(seed?: string) {
  return openWebBootstrap({
    ...(seed ? { seed: castSeed(seed), storage: "memory" as const } : { appName: "necropolis" }),
    policy: { reachability: "friends", presence: "friends" },
    async middenFactory(secretKey) {
      const options = new MiddenNodeOptions();
      if (secretKey) options.secret_key = secretKey;
      options.extra_alpns = ["haruspex/1"];
      return MiddenNode.create_with_options(options);
    },
  });
}
