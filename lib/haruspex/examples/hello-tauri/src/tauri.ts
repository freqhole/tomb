import { invoke } from "@tauri-apps/api/core";
import type { HelloApi, HelloIdentity } from "./api.js";

export function createTauriApi(): HelloApi {
  return {
    whoami: () => invoke<HelloIdentity>("whoami"),
  };
}
