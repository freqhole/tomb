import { readFileSync } from "node:fs";

import { describe, expect, inject, it } from "vitest";
import { z } from "zod";

import { decodeWithRegistry, encodeWithRegistry } from "../protocol/codec.js";
import { negotiate, type FeatureMap } from "../protocol/features.js";
import { checkTicketBundles, FRIEND_TICKETS_MAX_BYTES } from "../social/request/tickets.js";
import { attachTickets, type WireBody } from "../social/request/wire.js";
import { SEAL_TICKETS_FEATURE, SEAL_TICKETS_KINDS, type SealTicketsMessage } from "./tickets.js";
import { createSealManager, type SealInit, type SealManager } from "./wasm/index.js";

type Json = Record<string, unknown>;
interface Case { readonly name: string; readonly input: Json; readonly expect?: Json }

const read = <T>(path: string) =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/${path}`, import.meta.url), "utf8")) as T;
const kinds = read<{ valid: Case[]; invalid: Case[]; passthrough: Case[] }>("protocol/seal-tickets/messages.json");
const scenario = read<{
  now: number;
  features: Record<string, FeatureMap>;
  devices: Record<string, SealInit & { me: { identity: string } }>;
  steps: (Json & { op: string })[];
}>("scenarios/seal/ticket-exchange-on-connect.json");

describe("the haruspex:seal-tickets kinds", () => {
  it("match the shared fixture", () => {
    for (const test of kinds.valid) {
      const decoded = decodeWithRegistry(test.input, SEAL_TICKETS_KINDS);
      if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error(test.name);
      expect(encodeWithRegistry(decoded.message, SEAL_TICKETS_KINDS), test.name).toEqual(test.expect);
    }
    for (const test of kinds.invalid) {
      expect(() => decodeWithRegistry(test.input, SEAL_TICKETS_KINDS), test.name).toThrow();
    }
    for (const test of kinds.passthrough) {
      expect(decodeWithRegistry(test.input, SEAL_TICKETS_KINDS), test.name).toEqual({
        kind: "message",
        message: { kind: "app-extension", messageType: test.input.type, payload: test.input },
      });
    }
  });

  it("preserves a resync request through the wire and a tolerant older bundle reader", () => {
    const recorded = read<{ steps: { method: string; input: { bundle?: Json } }[] }>("seal/scenario-resync.json");
    const bundle = recorded.steps.find((step) => step.method === "on_tickets" && step.input.bundle?.resync)?.input.bundle;
    expect(bundle).toBeDefined();
    const offer: SealTicketsMessage = { type: "haruspex:seal-tickets", v: 1, bundles: [bundle!] };
    const wire = encodeWithRegistry({ kind: "core", message: offer }, SEAL_TICKETS_KINDS);
    const decoded = decodeWithRegistry(wire, SEAL_TICKETS_KINDS);
    expect(decoded.kind).toBe("message");
    if (decoded.kind !== "message" || decoded.message.kind !== "core" || decoded.message.message.type !== "haruspex:seal-tickets") {
      throw new Error("not a ticket offer");
    }
    const received = decoded.message.message.bundles[0]!;
    expect(received.resync).toEqual(bundle!.resync);
    expect(checkTicketBundles([received], bundle!.identity as string, [bundle!.device as string]).accepted).toEqual([bundle]);

    const oldReader = z.object({
      v: z.number(), device: z.string(), identity: z.string(), created_at: z.number(),
      tickets: z.array(z.unknown()), key_statements: z.array(z.unknown()).optional(),
    });
    const { resync: _resync, ...oldFields } = bundle!;
    expect(oldReader.parse(received)).toEqual(oldFields);
  });
});

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

function suites(bundles: readonly unknown[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const bundle of bundles as { tickets: { suite: string }[] }[]) {
    for (const { suite } of bundle.tickets) counts[suite] = (counts[suite] ?? 0) + 1;
  }
  return counts;
}

class World {
  readonly managers = new Map<string, SealManager>();
  readonly keys = new Map<string, string>();

  identity(device: string): string {
    return scenario.devices[device]!.me.identity;
  }

  manager(device: string): SealManager {
    return this.managers.get(device)!;
  }

  allowed(): Record<string, string[]> {
    const allowed: Record<string, string[]> = {};
    for (const [name, key] of [...this.keys].sort(([a], [b]) => (a < b ? -1 : 1))) {
      (allowed[this.identity(name)] ??= []).push(key);
    }
    for (const keys of Object.values(allowed)) keys.sort();
    return allowed;
  }

  /** the carrier check, then `on_tickets` for each bundle it accepts: (refusal reasons, manager error codes). */
  receive(step: Json, to: string, tickets: unknown): [string[], string[]] {
    const sender = this.identity(step.from as string);
    const proven = step.proven === undefined
      ? [...this.keys].filter(([name]) => this.identity(name) === sender).map(([, key]) => key)
      : strings(step.proven).map((name) => this.keys.get(name)!);
    const checked = checkTicketBundles(tickets, sender, proven);
    const errors = new Set<string>();
    for (const bundle of checked.accepted) {
      const effects = this.manager(to).call("on_tickets", { bundle: bundle as never, allowed: this.allowed(), now: scenario.now });
      for (const { code } of effects.errors) errors.add(code);
    }
    return [checked.refused.map(({ reason }) => reason), [...errors].sort()];
  }

  /** `name`'s bundle for the device key `to`, from its `issue` call (the same unused tickets each time). */
  issued(name: string, to: string): Json {
    const effects = this.manager(name).call("issue", { device: to, now: scenario.now });
    const ask = effects.ask.find((entry) => entry.type === "publish") as { bundle: Json } | undefined;
    if (!ask) throw new Error(`${name}: no bundle issued`);
    return ask.bundle;
  }

  /** the bundles a step carries: each named device's tickets issued to the step's receiving device. */
  outgoing(step: Json): Json[] {
    const to = this.keys.get(step.to as string)!;
    const bundles = strings(step.bundles).map((name) => this.issued(name, to));
    const first = bundles[0] as { tickets: { bytes: string }[]; identity: string };
    if (step.forge === true) {
      const bytes = first.tickets[0]!.bytes;
      const middle = Math.floor(bytes.length / 2);
      const flipped = bytes[middle] === "A" ? "B" : "A";
      first.tickets[0]!.bytes = `${bytes.slice(0, middle)}${flipped}${bytes.slice(middle + 1)}`;
    }
    if (typeof step.swap === "string") first.tickets = this.issued(step.swap, to).tickets as never;
    if (typeof step.identity === "string") first.identity = step.identity;
    return bundles;
  }

  async run(step: Json & { op: string }): Promise<void> {
    const at = JSON.stringify(step);
    const expected: [string[], string[]] = [strings(step.refused), strings(step.errors)];
    switch (step.op) {
      case "negotiate": {
        const agreed = negotiate(scenario.features[step.local as string], scenario.features[step.remote as string]);
        expect(agreed.supports(SEAL_TICKETS_FEATURE) !== undefined, at).toBe(step.offer === true);
        return;
      }
      case "publish": {
        const name = step.device as string;
        this.managers.set(name, await createSealManager(scenario.devices[name]!));
        const effects = this.manager(name).call("tick", { now: scenario.now });
        const ask = effects.ask.find((entry) => entry.type === "publish") as { bundle: Json } | undefined;
        expect(ask, at).toBeDefined();
        expect(suites([ask!.bundle]), at).toEqual(step.tickets);
        this.keys.set(name, ask!.bundle.device as string);
        return;
      }
      case "devices": {
        const active = strings(step.active).map((name) => this.keys.get(name)!);
        const effects = this.manager(step.device as string).call("on_devices", {
          identity: step.identity as string, active, now: scenario.now,
        });
        expect(effects.errors, at).toEqual([]);
        return;
      }
      case "friend_request":
      case "friend_accept": {
        const from = step.from as string;
        const body: WireBody = {
          type: step.op.replace("_", "-"), v: 1, fromNodeId: this.keys.get(from)!, fromUsername: this.identity(from),
        };
        const left = attachTickets(body, this.outgoing(step), step.current_suite as string);
        const inlined = body.tickets as unknown[];
        expect(new TextEncoder().encode(JSON.stringify(inlined)).length, at).toBeLessThanOrEqual(FRIEND_TICKETS_MAX_BYTES);
        expect(suites(inlined), at).toEqual(step.inlined);
        expect(left, at).toBe(step.left);
        expect(this.receive(step, step.to as string, body.tickets), at).toEqual(expected);
        return;
      }
      case "offer": {
        const offer: SealTicketsMessage = { type: "haruspex:seal-tickets", v: 1, bundles: this.outgoing(step) };
        const wire = encodeWithRegistry({ kind: "core", message: offer }, SEAL_TICKETS_KINDS);
        const decoded = decodeWithRegistry(wire, SEAL_TICKETS_KINDS);
        if (decoded.kind !== "message" || decoded.message.kind !== "core" || decoded.message.message.type !== "haruspex:seal-tickets") {
          throw new Error(`${at}: not an offer`);
        }
        expect(this.receive(step, step.to as string, decoded.message.message.bundles), at).toEqual(expected);
        return;
      }
      case "send": {
        const effects = this.manager(step.device as string).call("send", {
          to: { type: "person", id: step.to as string }, content_type: "haruspex:chat", body: "aGk", now: scenario.now,
        });
        expect(effects.errors, at).toEqual([]);
        expect(effects.emit.map(({ type }) => type), at).toContain(step.emit);
        return;
      }
      default:
        throw new Error(`unknown op ${step.op}`);
    }
  }
}

describe.skipIf(!inject("sealWasm"))("ticket-exchange-on-connect (skipped until `npm run build:seal-wasm`)", () => {
  it("runs the shared scenario", async () => {
    const world = new World();
    for (const step of scenario.steps) await world.run(step);
    for (const manager of world.managers.values()) manager.free();
  });
});
