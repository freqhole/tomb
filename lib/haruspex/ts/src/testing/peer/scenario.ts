// validate and run portable peer scenarios against injected test infrastructure.

import { z } from "zod";

import { parseDuration, scenarioDurationSchema } from "./scenario-duration.js";
import { cast, castAddressSigner, isCastAddress } from "./cast.js";
import { declaredPeersSchema, versionPolicySchema, type DeclaredScenario } from "./declared.js";
import { SETTLE_LIMIT_MS, withinWallTime } from "./loopback.js";
import type { CastAddress, Scenario, ScenarioEnv, ScenarioReport, ScenarioStep, ScenarioStepResult } from "./types.js";

export { parseDuration, scenarioDurationSchema } from "./scenario-duration.js";

const castNameSchema = z.enum(Object.values(cast).map(({ name }) => name));
const fieldsSchema = z.record(z.string(), z.unknown());

const relayHubJoin = "needs relay hub join: today a hub only holds for friends it admitted through an app knock, which would change the scenario's friend lists";

/** opt-in rewrites a runner can apply to any scenario; `unsupported` explains why it is skipped today. */
export const VARIATIONS: readonly { name: string; unsupported?: string }[] = [
  { name: "through-relay-hub", unsupported: relayHubJoin },
  { name: "two-hubs", unsupported: relayHubJoin },
  { name: "one-older-peer" },
  { name: "one-silent-peer" },
];

type Raw = Record<string, unknown>;

function rawList(object: Raw, key: string): unknown[] {
  const value = object[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${key} must be a list`);
  return value;
}

function mergeSetup(into: Raw, from: unknown, source: string, path: string): void {
  if (!isRecord(from)) throw new Error(`${source}: ${path} must be an object`);
  for (const [key, value] of Object.entries(from)) {
    const existing = into[key];
    if (existing === undefined) into[key] = value;
    else if (isRecord(existing) && isRecord(value)) mergeSetup(existing, value, source, `${path}.${key}`);
    else if (JSON.stringify(existing) !== JSON.stringify(value)) {
      throw new Error(`${source} conflicts with an earlier setting at ${path}.${key}`);
    }
  }
}

/**
 * replaces `use` with the named blocks (plain `name`, `cast`, `peers`, `steps` files): casts join
 * with the scenario's own order first, peer setups merge and must not disagree, and block steps run
 * in `use` order before the scenario's own steps.
 */
export function expandScenario(input: unknown, readBlock: (name: string) => unknown): unknown {
  if (!isRecord(input) || input.use === undefined) return input;
  const { use, ...scenario } = input;
  if (!Array.isArray(use) || !use.every((name) => typeof name === "string")) throw new Error("use must be a list of block names");
  const cast = [...rawList(scenario, "cast")];
  const peers: Raw = structuredClone((scenario.peers ?? {}) as Raw);
  const steps: unknown[] = [];
  use.forEach((name, index) => {
    if (use.indexOf(name) !== index) throw new Error(`block ${name} is listed twice`);
    const block = readBlock(name);
    if (!isRecord(block)) throw new Error(`block ${name} must be a JSON object`);
    if (block.name !== name) throw new Error(`block ${name} must be named ${name}`);
    const extra = Object.keys(block).find((key) => !["name", "cast", "peers", "steps"].includes(key));
    if (extra !== undefined) throw new Error(`block ${name} has unsupported field ${extra}`);
    for (const address of rawList(block, "cast")) if (!cast.includes(address)) cast.push(address);
    if (block.peers !== undefined) mergeSetup(peers, structuredClone(block.peers), `block ${name}`, "peers");
    steps.push(...rawList(block, "steps"));
  });
  steps.push(...rawList(scenario, "steps"));
  return { ...scenario, cast, ...(Object.keys(peers).length ? { peers } : {}), steps };
}

/** the older wire form does not send `expiresAt`, `requestDeadline` or `apps`, so these faults have nothing left to alter on an older peer. */
const STRIPPED_FAULTS = ["tampered-deadline", "malformed-apps"];

/**
 * applies one supported variation to an expanded scenario; a string is the reason a runner skips
 * it (it does not fit the cast, or it would undo the scenario's own fault).
 */
export function varyScenario(input: unknown, variation: string): Raw | string {
  if (!isRecord(input) || !Array.isArray(input.cast)) throw new Error("scenario needs a cast");
  const scenario = structuredClone(input) as Raw & { cast: string[]; steps: unknown[] };
  if (variation === "one-older-peer") {
    const older = scenario.cast.filter((address) => !address.includes("."))[1];
    if (older === undefined) return "does not fit this cast: one person";
    const peers = (scenario.peers ??= {}) as Raw;
    const setup = peers[older] as Raw | undefined;
    if (STRIPPED_FAULTS.includes(setup?.sends as string)) {
      return "the older peer's sends fault alters a field the older wire form does not send";
    }
    peers[older] = { ...setup, previous: true };
  } else if (variation === "one-silent-peer") {
    const silent = Object.values(cast).map(({ name }) => name)
      .find((name) => !scenario.cast.some((address) => address.split(".")[0] === name));
    if (silent === undefined) return "does not fit this cast: every cast member is already used";
    scenario.cast.push(silent);
    scenario.steps.push({ peer: silent, expect: { friends: { $length: 0 }, requests: { incoming: { $length: 0 } } } });
  } else {
    const reason = VARIATIONS.find(({ name }) => name === variation)?.unsupported;
    throw new Error(reason ? `${variation} is not supported yet: ${reason}` : `unknown variation ${variation}`);
  }
  return scenario;
}

/** the scenario's own variations, then the comma-separated `extra` list (`HARUSPEX_VARIATIONS`), without repeats. */
export function variationsToRun(scenario: { variations?: readonly string[] }, extra = ""): typeof VARIATIONS {
  const names = [...new Set([...(scenario.variations ?? []), ...extra.split(",").map((name) => name.trim()).filter(Boolean)])];
  return names.map((name) => {
    const variation = VARIATIONS.find((known) => known.name === name);
    if (!variation) throw new Error(`unknown variation ${name} in HARUSPEX_VARIATIONS`);
    return variation;
  });
}
function scenarioSchema<Name extends CastAddress>(addresses: z.ZodType<Name>) {
  return z.strictObject({
    name: z.string(),
    cast: z.array(addresses),
    peers: declaredPeersSchema(addresses, castNameSchema).optional(),
    policy: versionPolicySchema.optional(),
    steps: z.array(z.union([
      z.strictObject({ peer: addresses, do: z.string(), args: fieldsSchema.optional() }),
      z.strictObject({ peer: addresses, expect: fieldsSchema }),
      z.strictObject({ settle: z.literal(true) }),
      z.strictObject({ advance: scenarioDurationSchema }),
      z.strictObject({ offline: addresses }),
      z.strictObject({ online: addresses }),
      z.strictObject({ restart: addresses }),
    ])),
    knownBug: z.string().min(1).optional(),
    variations: z.array(z.enum(VARIATIONS.map(({ name }) => name))).refine(
      (names) => new Set(names).size === names.length, "a variation is listed twice",
    ).optional(),
  });
}

const singleKeyScenario = scenarioSchema(castNameSchema);
const deviceScenario = scenarioSchema(z.custom<CastAddress>(isCastAddress));

export function parseScenario(input: unknown): DeclaredScenario {
  return singleKeyScenario.parse(input);
}

export function parseDeviceScenario(input: unknown): DeclaredScenario<CastAddress> {
  const scenario = deviceScenario.parse(input);
  for (const address of scenario.cast) {
    const setup = scenario.peers?.[address];
    if (address.includes(".") && (!setup?.identity || !setup.device || `${setup.identity}.${setup.device}` !== address)) {
      throw new Error(`missing or mismatched device setup for ${address}`);
    }
  }
  const declared = new Set(scenario.cast);
  if (declared.size !== scenario.cast.length) throw new Error("duplicate device scenario address");
  for (const step of scenario.steps) {
    const address = "peer" in step ? step.peer : "offline" in step ? step.offline
      : "online" in step ? step.online : "restart" in step ? step.restart : undefined;
    if (address !== undefined && !declared.has(address)) throw new Error(`undeclared device scenario address ${address}`);
  }
  return scenario;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matches(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((item) => actual.some((value) => matches(item, value)));
  }
  if (isRecord(expected)) {
    const entries = Object.entries(expected);
    if (Array.isArray(actual)) {
      return entries.length === 1 && entries[0][0] === "$length" && entries[0][1] === actual.length;
    }
    if (typeof actual === "number") {
      return entries.length === 1 && entries[0][0] === "$atLeast" &&
        typeof entries[0][1] === "number" && actual >= entries[0][1];
    }
    return isRecord(actual) && entries.every(([key, value]) =>
      Object.hasOwn(actual, key) && matches(value, actual[key]),
    );
  }
  return expected === actual;
}

/**
 * lets every peer finish what it started (timers, incoming streams) and the network deliver what
 * that sent. fails after `SETTLE_LIMIT_MS` of wall time, naming the peers not idle and the handler
 * tasks still running.
 */
export async function settleScenario<Name extends CastAddress>(env: ScenarioEnv<Name>, step?: number): Promise<void> {
  const busy = new Set<string>();
  await withinWallTime(SETTLE_LIMIT_MS, settlePeers(env, busy), () =>
    `settle exceeded ${SETTLE_LIMIT_MS}ms at step ${step ?? "-"}; peers not idle: [${[...busy].join(", ")}]; ` +
    `${env.network.pendingHandlers()} loopback handler tasks unfinished`);
}

async function settlePeers<Name extends CastAddress>(env: ScenarioEnv<Name>, busy: Set<string>): Promise<void> {
  await env.network.settle();
  const peers = (Object.keys(env.peers) as Name[]).map((name) => [name, env.peers[name]] as const)
    .filter(([, peer]) => peer.idle !== undefined);
  if (peers.length === 0) return;
  for (let round = 0; round < 3; round++) {
    for (const [name] of peers) busy.add(name);
    await Promise.all(peers.map(async ([name, peer]) => {
      await peer.idle?.();
      busy.delete(name);
    }));
    await env.network.settle();
  }
}

async function runStep<Name extends CastAddress>(
  index: number, step: ScenarioStep<Name>, env: ScenarioEnv<Name>,
): Promise<ScenarioStepResult<Name>> {
  if ("do" in step) {
    const result = await env.peers[step.peer].run(step.do, step.args ?? {});
    if (!result.ok) return { index, step, ok: false, message: result.error };
  } else if ("expect" in step) {
    const view = await env.peers[step.peer].view();
    if (!matches(step.expect, view)) {
      const expected = JSON.stringify(step.expect);
      const actual = JSON.stringify(view);
      return { index, step, ok: false, expected, actual, message: `expected ${expected} but got ${actual}` };
    }
  } else if ("settle" in step) {
    await settleScenario(env, index);
  } else if ("advance" in step) {
    env.clock.advance(parseDuration(step.advance));
    await settleScenario(env, index);
  } else if ("offline" in step) {
    env.network.setOnline(castAddressSigner(step.offline).key, false);
  } else if ("online" in step) {
    env.network.setOnline(castAddressSigner(step.online).key, true);
  } else {
    await env.peers[step.restart].restart();
  }
  return { index, step, ok: true };
}

export function createScenarioStepper<Name extends CastAddress>(scenario: Scenario<Name>, env: ScenarioEnv<Name>) {
  let index = 0;
  let busy = false;
  return {
    get index() { return index; },
    get done() { return index >= scenario.steps.length; },
    async next(): Promise<ScenarioStepResult<Name> | undefined> {
      if (busy) throw new Error("scenario step is already running");
      const step = scenario.steps[index];
      if (step === undefined) return undefined;
      busy = true;
      try {
        const result = await runStep(index, step, env);
        index++;
        return result;
      } finally {
        busy = false;
      }
    },
    /** rewinds the cursor, not the environment; build a fresh world to replay side effects. */
    reset() {
      if (busy) throw new Error("scenario step is already running");
      index = 0;
    },
  };
}

export async function runScenario<Name extends CastAddress>(scenario: Scenario<Name>, env: ScenarioEnv<Name>): Promise<ScenarioReport<Name>> {
  const steps: ScenarioStepResult<Name>[] = [];
  const stepper = createScenarioStepper(scenario, env);
  for (let result = await stepper.next(); result; result = await stepper.next()) steps.push(result);
  return { name: scenario.name, ok: steps.every(({ ok }) => ok), steps, knownBug: scenario.knownBug };
}

/** a scenario labelled `knownBug` must fail; once it passes the bug is fixed and the label has to go. */
export function expectScenarioPasses(report: ScenarioReport<CastAddress>): void {
  if (report.knownBug !== undefined) {
    if (!report.ok) return;
    throw new Error(`scenario "${report.name}" passes but is labelled known bug "${report.knownBug}": remove the label`);
  }
  if (report.ok) return;
  const failures = report.steps.filter(({ ok }) => !ok).map(({ index, step, message }) =>
    `step ${index + 1} (${JSON.stringify(step)}): ${message ?? "failed"}`,
  );
  throw new Error([`scenario "${report.name}" failed`, ...failures].join("\n"));
}
