import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const host = "127.0.0.1";
const port = 5174;
const root = fileURLToPath(new URL("../", import.meta.url));
const vite = resolve(root, "node_modules/.bin/vite");
const clientUrl = `http://${host}:${port}/@vite/client`;

function portIsOpen() {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(800);
    socket.once("connect", () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once("error", () => resolveProbe(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolveProbe(false);
    });
  });
}

async function viteIsReady() {
  try {
    const response = await fetch(clientUrl, { signal: AbortSignal.timeout(800) });
    return response.ok;
  } catch {
    return false;
  }
}

if (await portIsOpen()) {
  if (await viteIsReady()) process.exit(0);
  throw new Error(`port ${port} is already in use by a server other than Vite`);
}

const child = spawn(vite, ["--host", host, "--port", String(port), "--strictPort"], {
  cwd: root,
  detached: true,
  stdio: "ignore",
});
child.unref();

for (let attempt = 0; attempt < 60; attempt += 1) {
  if (await viteIsReady()) process.exit(0);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
}

throw new Error(`Vite did not become ready on port ${port}`);
