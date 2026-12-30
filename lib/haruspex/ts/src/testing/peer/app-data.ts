// direct app data scenario commands, the twin of the rust world's: `subscribeAppData {app, refused?}`
// keeps every frame the app receives, `sendAppData {app, to, body | pad, result, times?}` checks how
// each direct send ended, and `probeAppData {to, app, body?, fields?, bytes?}` writes one raw app
// data frame from this peer's key (extra `fields` such as a forged `from`, or padding to `bytes`).
// the view counts app data drops and frames over the global frame cap.

import type { PeerKey } from "../../identity/index.js";
import type { LocalPeer, PeerFinding } from "../../peer/api.js";
import type { createAppData } from "../../peer/core/app-data.js";
import type { createProbe } from "./probe.js";

const COMMANDS = new Set(["subscribeAppData", "sendAppData", "probeAppData"]);
const encoder = new TextEncoder();

export const isAppDataCommand = (command: string) => COMMANDS.has(command);

export function createAppDataScenario(
  peer: LocalPeer, keyOf: (value: unknown, device?: boolean) => PeerKey | undefined,
  nameOf: (id: string) => string, probe?: ReturnType<typeof createProbe>,
  host?: {
    appData: Pick<ReturnType<typeof createAppData>, "subscribe">;
    canSend(app: string, to: PeerKey): Promise<boolean>;
  },
) {
  const received: { app: string; from: string; body: unknown }[] = [];
  return {
    async run(command: string, args: Readonly<Record<string, unknown>>): Promise<{ ok: true } | { ok: false; error: string }> {
      const app = args.app;
      if (typeof app !== "string") return { ok: false, error: "missing app" };
      const body = typeof args.pad === "number" ? "x".repeat(args.pad) : args.body ?? null;
      switch (command) {
        case "subscribeAppData": {
          const listener: Parameters<ReturnType<LocalPeer["as"]>["subscribe"]>[0] = ({ app, from, body }) => {
            received.push({ app, from: nameOf(from), body });
          };
          const subscribed = await peer.as(app).subscribe(listener);
          if (subscribed.ok) host?.appData.subscribe(app, listener);
          const refused = subscribed.ok ? undefined : subscribed.reason;
          return refused === args.refused ? { ok: true }
            : { ok: false, error: `expected refusal ${String(args.refused)}, got ${String(refused)}` };
        }
        case "sendAppData": {
          const to = keyOf(args.to);
          if (to === undefined) return { ok: false, error: "unknown app data target" };
          const times = typeof args.times === "number" ? args.times : 1;
          for (let index = 0; index < times; index++) {
            const result = host && !await host.canSend(app, to) ? "refused" : await peer.as(app).send(to, body);
            if (result !== args.result) return { ok: false, error: `expected ${String(args.result)}, got ${result}` };
          }
          return { ok: true };
        }
        default: {
          const to = keyOf(args.to, true);
          if (probe === undefined || to === undefined) return { ok: false, error: "probeAppData requires a known target" };
          const fields = typeof args.fields === "object" && args.fields !== null ? args.fields : {};
          const frame: Record<string, unknown> = { type: `${app}:data`, v: 1, body, ...fields };
          let bytes = encoder.encode(JSON.stringify(frame));
          if (typeof args.bytes === "number") {
            frame.pad = "";
            const base = encoder.encode(JSON.stringify(frame)).byteLength;
            frame.pad = "x".repeat(Math.max(0, args.bytes - base));
            bytes = encoder.encode(JSON.stringify(frame));
            if (bytes.byteLength !== args.bytes) return { ok: false, error: `cannot pad an app data frame to ${args.bytes} bytes` };
          }
          return probe.raw(to, bytes);
        }
      }
    },
    view(findings: readonly PeerFinding[]) {
      const dropped: Record<string, number> = {};
      for (const finding of findings) {
        if (finding.code !== "reachability_dropped") continue;
        const counts = (JSON.parse(finding.detail) as { counts?: Record<string, number> }).counts ?? {};
        for (const [label, count] of Object.entries(counts)) {
          if (label.startsWith("app_data") || label === "frame_oversize") dropped[label] = count;
        }
      }
      return { received: structuredClone(received), dropped };
    },
  };
}
