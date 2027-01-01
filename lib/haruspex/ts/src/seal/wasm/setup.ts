// vitest global setup: finds the seal wasm once. building it takes minutes, so a missing build
// skips the seal tests with a message instead of building here.
import { existsSync } from "node:fs";
import type { TestProject } from "vitest/node";
import { logger } from "../../log.js";

const log = logger("seal.wasm");

declare module "vitest" {
  interface ProvidedContext { sealWasm: boolean }
}

export default function setup(project: TestProject) {
  const built = existsSync(new URL("./pkg/seal_bg.wasm", import.meta.url));
  if (!built) log.warn("missing", "seal wasm unavailable");
  project.provide("sealWasm", built);
}
