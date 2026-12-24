import { render } from "solid-js/web";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { createRemoteBootstrap, openWebBootstrap } from "@freqhole/haruspex/peer";
import { FirstRunFlow, SocialPanel } from "@freqhole/haruspex/solid/ui";
import "@freqhole/haruspex/theme.css";

const root = document.getElementById("root");
if (!root) throw new Error("necropolis root element is missing");

async function start() {
  const { shellChannel } = await import("../../shell/bridge.js");
  if (shellChannel) return createRemoteBootstrap(shellChannel);

  return openWebBootstrap({
    seed: import.meta.env.VITE_NECROPOLIS_NAME ?? "",
    storage: "memory",
    policy: { reachability: "friends", presence: "friends" },
    async middenFactory(secretKey) {
      const options = new MiddenNodeOptions();
      if (secretKey) options.secret_key = secretKey;
      options.extra_alpns = ["haruspex/1"];
      return MiddenNode.create_with_options(options);
    },
  });
}

void start().then(bootstrap => {
  render(
    () => (
      <FirstRunFlow bootstrap={bootstrap}>
        {peer => <SocialPanel peer={peer} />}
      </FirstRunFlow>
    ),
    root,
  );
}).catch(error => {
  root.textContent = error instanceof Error ? error.message : String(error);
});
