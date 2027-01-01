import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { negotiate } from "../protocol/features.js";
import { agentToWire, parseAgent } from "./agent.js";
import { evaluatePeer, parseVersionPolicy } from "./policy.js";
import { compareSemver, formatSemver, parseSemver, rangeContains, versionRange } from "./semver.js";

interface Fixture {
  parse_cases: { input: string; major: number; minor: number; patch: number; prerelease: string[]; text: string }[];
  reject_cases: string[];
  order_chain: string[];
  equal_pairs: [string, string][];
  range_cases: { from: string; to: string; contains: { version: string; expected: boolean }[] }[];
  agent_cases: { name: string; input: unknown; expected: { name: string; version: string } | null }[];
  policies: Record<string, unknown>;
  verdict_cases: {
    name: string;
    policy: string;
    agent: unknown;
    features?: Record<string, number>;
    expected: unknown;
  }[];
  invalid_policies: { name: string; policy: unknown }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/version/policy.json", import.meta.url),
  "utf8",
)) as Fixture;

function version(text: string) {
  const parsed = parseSemver(text);
  if (!parsed.ok) throw new Error(`${text}: ${parsed.error}`);
  return parsed.value;
}

describe("shared version fixture", () => {
  it.each(fixture.parse_cases)("parses $input", (testCase) => {
    const parsed = version(testCase.input);
    expect([parsed.major, parsed.minor, parsed.patch]).toEqual([testCase.major, testCase.minor, testCase.patch]);
    expect(parsed.prerelease).toEqual(testCase.prerelease);
    expect(formatSemver(parsed)).toBe(testCase.text);
  });

  it("rejects every malformed version", () => {
    for (const input of fixture.reject_cases) {
      expect(parseSemver(input).ok, JSON.stringify(input)).toBe(false);
    }
    expect(parseSemver(5).ok).toBe(false);
  });

  it("orders the chain strictly ascending", () => {
    const chain = fixture.order_chain;
    for (const [index, left] of chain.entries()) {
      for (const [offset, right] of chain.entries()) {
        expect(compareSemver(version(left), version(right)), `${left} against ${right}`)
          .toBe(Math.sign(index - offset));
      }
    }
  });

  it("compares equal pairs as equal", () => {
    for (const [left, right] of fixture.equal_pairs) {
      expect(compareSemver(version(left), version(right))).toBe(0);
    }
  });

  it("treats from as inside and to as outside", () => {
    for (const testCase of fixture.range_cases) {
      const range = versionRange(version(testCase.from), version(testCase.to));
      if (!range.ok) throw new Error(range.error);
      for (const member of testCase.contains) {
        expect(rangeContains(range.value, version(member.version)), member.version).toBe(member.expected);
      }
    }
  });

  it.each(fixture.agent_cases)("reads the agent: $name", (testCase) => {
    const agent = parseAgent(testCase.input);
    expect(agent === undefined ? null : agentToWire(agent)).toEqual(testCase.expected);
  });

  it("accepts every fixture policy and refuses the invalid ones", () => {
    for (const [name, policy] of Object.entries(fixture.policies)) {
      expect(parseVersionPolicy(policy).ok, name).toBe(true);
    }
    for (const testCase of fixture.invalid_policies) {
      expect(parseVersionPolicy(testCase.policy).ok, testCase.name).toBe(false);
    }
  });

  it.each(fixture.verdict_cases)("judges the peer: $name", (testCase) => {
    const policy = parseVersionPolicy(fixture.policies[testCase.policy]);
    if (!policy.ok) throw new Error(policy.error);
    const features = testCase.features ?? {};
    const agent = testCase.agent === null ? undefined : parseAgent(testCase.agent);
    expect(evaluatePeer(agent, negotiate(features, features), policy.value)).toEqual(testCase.expected);
  });
});
