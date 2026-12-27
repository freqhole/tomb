// validate and run portable peer scenarios against injected test infrastructure.

import { z } from "zod";

import { cast, castAddressSigner, isCastAddress } from "./cast.js";
import { declaredPeersSchema, versionPolicySchema, type DeclaredScenario } from "./declared.js";
import { MAX_UNIX_MILLIS } from "../../social/core/primitives.js";
import type { CastAddress, Scenario, ScenarioEnv, ScenarioReport, ScenarioStep, ScenarioStepResult } from "./types.js";

const durationUnits = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function durationMillis(text: string): number | undefined {
  const match = /^([1-9][0-9]*)([smhd])$/.exec(text);
  if (!match || match[0] !== text) return undefined;
  const millis = Number(match[1]) * durationUnits[match[2] as keyof typeof durationUnits];
  return Number.isSafeInteger(millis) && millis <= MAX_UNIX_MILLIS ? millis : undefined;
}

export function parseDuration(text: string): number {
  const millis = durationMillis(text);
  if (millis === undefined) throw new Error(`invalid scenario duration: ${text}`);
  return millis;
}

const castNameSchema = z.enum(Object.values(cast).map(({ name }) => name));
const fieldsSchema = z.record(z.string(), z.unknown());
export const scenarioDurationSchema = z.string().refine((value) => durationMillis(value) !== undefined, {
  message: "expected a positive integer duration with s, m, h or d suffix within the safe millisecond range",
});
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
    return isRecord(actual) && entries.every(([key, value]) =>
      Object.hasOwn(actual, key) && matches(value, actual[key]),
    );
  }
  return expected === actual;
}

/** lets every peer finish what it started (timers, incoming streams) and the network deliver what that sent. */
export async function settleScenario<Name extends CastAddress>(env: ScenarioEnv<Name>): Promise<void> {
  await env.network.settle();
  const peers = Object.keys(env.peers).map((name) => env.peers[name as Name]).filter((peer) => peer.idle !== undefined);
  if (peers.length === 0) return;
  for (let round = 0; round < 3; round++) {
    await Promise.all(peers.map((peer) => peer.idle?.()));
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
    await settleScenario(env);
  } else if ("advance" in step) {
    env.clock.advance(parseDuration(step.advance));
    await settleScenario(env);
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
  return { name: scenario.name, ok: steps.every(({ ok }) => ok), steps };
}

export function expectScenarioPasses(report: ScenarioReport<CastAddress>): void {
  if (report.ok) return;
  const failures = report.steps.filter(({ ok }) => !ok).map(({ index, step, message }) =>
    `step ${index + 1} (${JSON.stringify(step)}): ${message ?? "failed"}`,
  );
  throw new Error([`scenario "${report.name}" failed`, ...failures].join("\n"));
}
