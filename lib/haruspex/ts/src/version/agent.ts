// the release identity a peer reports in `capabilities.agent`: an app name and a semver. the
// agent is self-reported and spoofable: it is for user experience and policy, never for
// authorization. a missing or malformed agent is simply absent, never an error.

import { formatSemver, parseSemver, type Semver } from "./semver.js";

/** the longest accepted agent name in bytes. */
export const MAX_AGENT_NAME_BYTES = 64;

export interface AgentInfo {
  readonly name: string;
  readonly version: Semver;
}

/** the wire form: `version` is the canonical text, so build metadata is gone. */
export interface WireAgent {
  readonly name: string;
  readonly version: string;
}

export function isAgentName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 &&
    new TextEncoder().encode(name).length <= MAX_AGENT_NAME_BYTES;
}

/** reads an agent from any value; anything malformed is `undefined`. */
export function parseAgent(value: unknown): AgentInfo | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { name, version } = value as Record<string, unknown>;
  if (!isAgentName(name)) return undefined;
  const parsed = parseSemver(version);
  return parsed.ok ? { name, version: parsed.value } : undefined;
}

export function agentToWire(agent: AgentInfo): WireAgent {
  return { name: agent.name, version: formatSemver(agent.version) };
}
