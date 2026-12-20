import type { AppEntry } from "@freqhole/haruspex/inbox";

export type HelloAppId = "hello-haruspex";

export interface HelloAppInfo {
  readonly id: HelloAppId;
  readonly name: string;
  readonly manifest: string;
}

export const HELLO_HARUSPEX_APP = {
  id: "hello-haruspex",
  name: "hello haruspex",
  manifest: "manifest.webmanifest",
} as const;

export function inboxAppEntry(app: HelloAppInfo): AppEntry {
  return { app: app.id, name: app.name, kinds: [], version: 1 };
}
