import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const shim = "?local-iroh-relay";

// spawns a test process that announces readiness with one JSON line on stdout.
export function spawnJson(command, args, env = {}) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...env } });
  const closed = new Promise(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    lines.on("line", line => {
      if (line.startsWith("{")) resolve(JSON.parse(line));
    });
    child.once("error", reject);
    child.once("close", code => reject(new Error(`${command} exited before readiness (${code})`)));
  });
  return { child, closed, ready };
}

// waits until a rust dev bridge (`serve_bridge`) answers a bootstrap request.
export async function bridgeReady(endpoint, token) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const ready = await fetch(`${endpoint}/call?token=${encodeURIComponent(token)}`, {
      method: "POST",
      body: JSON.stringify({ method: "bootstrap_state", params: {} }),
      signal: AbortSignal.timeout(1_000),
    }).then(response => response.ok, () => false);
    if (ready) return;
    if (Date.now() >= deadline) throw new Error("Rust bridge did not accept a bootstrap request");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// the smokes' iroh relay. by default peers use the public n0 relays and discovery. to avoid their rate limits,
// start a loopback relay yourself (`cargo install iroh-relay --features server`, then `iroh-relay --dev`, which
// serves plain http on port 3340) and set SMOKE_IROH_RELAY=http://127.0.0.1:3340 so every peer homes on it.
export async function irohRelay(setting = process.env.SMOKE_IROH_RELAY) {
  if (!setting || setting === "n0") return { plugins: [], args: [], env: {}, close: async () => {} };
  const url = setting;
  return {
    // vite: each browser peer's midden node homes on this relay; the examples set no relay, so midden would use n0.
    plugins: [{
      name: "local-iroh-relay",
      enforce: "pre",
      async resolveId(id, importer, options) {
        if (id !== "@freqhole/midden") return;
        const real = await this.resolve(id, importer, { ...options, skipSelf: true });
        return real && `${real.id}${shim}`;
      },
      load(id) {
        if (!id.endsWith(shim)) return;
        const real = JSON.stringify(`/@fs${id.slice(0, -shim.length)}`);
        return `import { MiddenNode } from ${real};
export * from ${real};
const create = MiddenNode.create_with_options;
MiddenNode.create_with_options = options => {
  options.relay_urls = [${JSON.stringify(url)}];
  return create.call(MiddenNode, options);
};`;
      },
    }],
    // chromium: n0 relay and discovery hosts do not resolve, so a stray public dependency fails instead of passing.
    args: ["--host-resolver-rules=MAP *.iroh.link ~NOTFOUND"],
    // the Rust bridge reads this and homes its endpoints on the same relay.
    env: { SMOKE_IROH_RELAY: url },
    close: async () => {},
  };
}
