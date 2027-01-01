// exhaustive small-scope checker for the seal committer rules (HP-1). not production code.
// every interleaving of deliveries, acks, log sync, timers, self-updates, sends and every order of
// sibling commit hashes, for up to four identities (two devices for each of the first two), within
// each scenario's budget. the `group-*` scenarios are the group thread cases of the group log spec
// (the group log itself is checked by group-check.ts). a state with no protocol step left must
// have one epoch, every live allowed device in it, no removed one, and every message read, never
// sealed where a removed device can read it. where a fork can stay silent (a commit lost for good,
// or one side past the horizon), one more message from each live device is sent first.
//
// needs node 22.18 or newer: node tools/seal-model/check.ts
// flags: --rules=current|proposed (default both), --ablate (turn each proposed rule off in turn),
// --without=rule,rule (only those), --timely (timers wait for the network to drain), --only=a,b
// (scenarios), --limit=N states, --welcome=stage|ack|settled (try another release point),
// --random=N (N random runs to the end instead of the breadth-first search, for the depth the
// limit cuts off), --probe (every scenario sends once more before the check: what heals on the next
// traffic passes), --rotations=N and --messages=N (override every budget), --quiet (no traces).

import { CURRENT, itemKey, Model, PROPOSED, type Rules, type Scenario, type State } from "./model.ts";

export const SCENARIOS: readonly Scenario[] = [
  { name: "rotate-race", devices: ["a1", "b1"], before: ["a1", "b1"], after: ["a1", "b1"], rotations: 2, messages: 1 },
  { name: "rotate-three", devices: ["a1", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "b1", "b2"], rotations: 2, messages: 1 },
  { name: "add", devices: ["a1", "a2", "b1"], before: ["a1", "b1"], after: ["a1", "a2", "b1"], rotations: 1, messages: 1 },
  { name: "add-committer-offline", devices: ["a1", "a2", "b1"], before: ["a1", "b1"], after: ["a1", "a2", "b1"], dead: ["a1"], rotations: 0, messages: 1 },
  { name: "add-committer-dies", devices: ["a1", "a2", "b1"], before: ["a1", "b1"], after: ["a1", "a2", "b1"], mayDie: "a1", rotations: 0, messages: 1, probe: true },
  { name: "add-four", devices: ["a1", "a2", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "a2", "b1", "b2"], rotations: 0, messages: 1 },
  { name: "remove", devices: ["a1", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "b1"], rotations: 1, messages: 1 },
  { name: "remove-committer-offline", devices: ["a1", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "b1"], dead: ["b1"], rotations: 1, messages: 1 },
  { name: "swap", devices: ["a1", "a2", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "a2", "b1"], rotations: 0, messages: 1 },
  { name: "past-horizon", devices: ["a1", "b1"], before: ["a1", "b1"], after: ["a1", "b1"], rotations: 4, messages: 0, probe: true },
  { name: "lost-commit", devices: ["a1", "b1"], before: ["a1", "b1"], after: ["a1", "b1"], rotations: 1, messages: 1, drops: 1, probe: true },
  { name: "rekey", devices: ["a1", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "b1", "b2"], rotations: 0, messages: 1, rekey: true },
  { name: "expired-keep", devices: ["a1", "b1", "b2"], before: ["a1", "b1", "b2"], after: ["a1", "b1", "b2"], rotations: 2, messages: 1, expiry: true },
  // groups (the group log spec): three or four identities, the change comes from the group log
  { name: "group-add", devices: ["a1", "b1", "c1"], before: ["a1", "b1"], after: ["a1", "b1", "c1"], rotations: 1, messages: 1 },
  { name: "group-remove", devices: ["a1", "b1", "c1"], before: ["a1", "b1", "c1"], after: ["a1", "b1"], rotations: 2, messages: 1 },
  { name: "group-remove-admin-offline", devices: ["a1", "b1", "c1"], before: ["a1", "b1", "c1"], after: ["a1", "b1"], dead: ["a1"], rotations: 1, messages: 1 },
  { name: "group-add-admin-offline", devices: ["a1", "b1", "c1"], before: ["a1", "b1"], after: ["a1", "b1", "c1"], dead: ["a1"], rotations: 0, messages: 1 },
  { name: "group-swap", devices: ["a1", "b1", "c1", "d1"], before: ["a1", "b1", "c1"], after: ["a1", "b1", "d1"], rotations: 1, messages: 1 },
];

interface Outcome { states: number; complete: boolean; failures: Map<string, string[]>; resynced?: number }

const sorted = (o: object) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));

function key(s: State): string {
  const parent = (n: string) => s.nodes[n].parent ?? "";
  // only siblings are ever compared: group the order by parent (the sort is stable)
  const order = [...s.order].sort((a, b) => (parent(a) === parent(b) ? 0 : parent(a) < parent(b) ? -1 : 1));
  return JSON.stringify([
    order,
    Object.values(s.dev).map((d) => [d.knows, sorted(d.t), d.pend, d.held.map(itemKey), d.rel, d.orphans.map(itemKey), d.dead, d.got, d.readd, sorted(d.merged), d.lost]),
    s.net.map(itemKey), s.msgs, s.rotations, s.messages, s.drops, s.died,
  ]);
}

/** one more message from each live device (a new thread if it holds none), then the first enabled
 * protocol step until none is. */
function probe(model: Model, sc: Scenario, from: State): State {
  let s = from;
  for (const d of sc.after) {
    const send = model.steps({ ...s, messages: 1 }).find((each) => each.label.startsWith(`${d} sends message`));
    if (!send) continue;
    s = send.run()[0];
    for (let i = 0; i < 200; i++) {
      const step = model.steps(s).find((each) => each.protocol);
      if (!step) break;
      s = step.run()[0];
    }
  }
  return s;
}

/** a small seeded generator, so a random failure can be run again. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `walks` random runs to the end, checked at every state with no protocol step left. */
function walk(sc: Scenario, rules: Rules, timely: boolean, walks: number): Outcome {
  const model = new Model(sc, rules);
  const next = random(1);
  const failures = new Map<string, string[]>();
  let states = 0;
  let complete = true;
  let resynced = 0;
  for (let w = 0; w < walks; w++) {
    let state = model.initial();
    const trace: string[] = [];
    for (let length = 0; ; length++) {
      let steps = model.steps(state);
      if (!steps.some((s) => s.protocol)) check(model, sc, state, () => trace, failures);
      if (timely && steps.some((s) => s.urgent)) steps = steps.filter((s) => s.urgent || !s.protocol);
      if (steps.length === 0) break;
      // a run this long is a loop of resyncs: count it rather than follow it
      if (length === 400) { complete = false; break; }
      const step = steps[Math.floor(next() * steps.length)];
      const after = step.run();
      state = after[Math.floor(next() * after.length)];
      trace.push(step.label);
      states++;
    }
    if (state.resyncs > 0) resynced++;
  }
  return { states, complete, failures, resynced };
}

function check(model: Model, sc: Scenario, state: State, trace: () => string[], failures: Map<string, string[]>) {
  const broken = model.quiescent(sc.probe ? probe(model, sc, state) : state);
  if (broken === undefined) return;
  const kind = broken.split(":")[0];
  const found = failures.get(kind);
  const steps = trace();
  if (!found || steps.length + 1 < found.length) failures.set(kind, [...steps, `=> ${broken}`]);
}

function explore(sc: Scenario, rules: Rules, timely: boolean, limit: number): Outcome {
  const model = new Model(sc, rules);
  const start = model.initial();
  const seen = new Set<string>([key(start)]);
  const back: [number, string][] = [[-1, ""]];
  // breadth first, so the first trace of each failure is a shortest one
  let frontier: [State, number][] = [[start, 0]];
  const failures = new Map<string, string[]>();
  let complete = true;
  const trace = (at: number) => {
    const out: string[] = [];
    for (let i = at; i > 0; i = back[i][0]) out.unshift(back[i][1]);
    return out;
  };
  while (frontier.length) {
    const next: [State, number][] = [];
    for (const [state, id] of frontier) {
      let steps = model.steps(state);
      if (!steps.some((s) => s.protocol)) check(model, sc, state, () => trace(id), failures);
      if (timely && steps.some((s) => s.urgent)) steps = steps.filter((s) => s.urgent || !s.protocol);
      for (const step of steps) {
        for (const after of step.run()) {
          const k = key(after);
          if (seen.has(k)) continue;
          if (seen.size >= limit) { complete = false; continue; }
          seen.add(k);
          next.push([after, back.length]);
          back.push([id, step.label]);
        }
      }
    }
    frontier = next;
  }
  return { states: seen.size, complete, failures };
}

const flag = (name: string): string | undefined => {
  const found = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  return found === undefined ? undefined : found.slice(name.length + 3);
};

const timely = flag("timely") !== undefined;
const limit = Number(flag("limit") ?? 600_000);
const walks = Number(flag("random") ?? 0);
const probeAll = flag("probe") !== undefined;
const only = flag("only")?.split(",");
const verbose = flag("quiet") === undefined;
const named = flag("rules");
const without = flag("without")?.split(",") as (keyof Rules)[] | undefined;
const sets: [string, Rules][] = without !== undefined
  ? without.map((rule) => [`proposed without ${rule}`, { ...PROPOSED, [rule]: CURRENT[rule] }])
  : flag("ablate") !== undefined
  ? [
    ...(Object.keys(PROPOSED) as (keyof Rules)[])
      .filter((rule) => PROPOSED[rule] !== CURRENT[rule])
      .map((rule): [string, Rules] => [`proposed without ${rule}`, { ...PROPOSED, [rule]: CURRENT[rule] }]),
    ["proposed with welcomes sent with the commit", { ...PROPOSED, welcome: "stage" }],
    ["proposed with welcomes after the settle window", { ...PROPOSED, welcome: "settled" }],
  ]
  : ([["current", CURRENT], ["proposed", { ...PROPOSED, welcome: (flag("welcome") ?? PROPOSED.welcome) as Rules["welcome"] }]] as [string, Rules][])
    .filter(([name]) => !named || named === name);
const scenarios = SCENARIOS.filter((s) => !only || only.includes(s.name)).map((s) => ({
  ...s,
  rotations: Number(flag("rotations") ?? s.rotations),
  messages: Number(flag("messages") ?? s.messages),
  probe: probeAll || s.probe,
}));

let failed = false;
for (const [name, rules] of sets) {
  console.log(`\n## rules: ${name}${timely ? " (timely)" : ""}`);
  for (const sc of scenarios) {
    const { states, complete, failures, resynced } = walks ? walk(sc, rules, timely, walks) : explore(sc, rules, timely, limit);
    const cut = walks ? " over random runs (some cut)" : " (cut at the limit)";
    const cost = resynced === undefined ? "" : `, ${resynced} of ${walks} runs resynced`;
    console.log(`${sc.name}: ${states} states${complete ? "" : cut}${cost}: ${failures.size === 0 ? "ok" : `FAILS ${[...failures.keys()].join(", ")}`}`);
    if (failures.size && name === "proposed") failed = true;
    if (verbose) for (const lines of failures.values()) console.log(lines.map((l) => `    ${l}`).join("\n"));
  }
}
process.exitCode = failed ? 1 : 0;
