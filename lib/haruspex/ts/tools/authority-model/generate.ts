// run with node tools/authority-model/generate.ts to regenerate the cross-language oracle.
import { writeFileSync } from "node:fs";
import { emptyTally, enumerate, KEYS } from "./check.ts";
import { derive, RulesTooNew, statusOf, type Kind, type Op } from "./model.ts";

type Step = readonly [kind: Kind, by: number, key: number, deps: readonly number[], rules?: number];
const g: Step = ["genesis", 0, 0, []];
const b: Step = ["add", 0, 1, [0]];
const c: Step = ["add", 0, 2, [1]];
const evict: Step = ["remove", 0, 1, [2]];
const counter: Step = ["remove", 1, 0, [2]];

function fixture(name: string, steps: readonly Step[]) {
  const ops = steps.map(([kind, by, key, deps, rules], index) => ({
    index, kind, by, key, deps, ...(rules === undefined ? {} : { rules }),
  }));
  const history: Op[] = ops.map(({ index, deps, ...op }) => ({
    ...op, id: String(index), deps: deps.map(String),
  }));
  try {
    const derived = derive(history);
    const past: Set<number>[] = [];
    for (const { deps } of ops) past.push(new Set(deps.flatMap((dep) => [dep, ...past[dep]])));
    const members = ops.filter(({ index }) => derived.valid.has(String(index)));
    const hits = members.filter(({ kind }) => kind === "remove");
    const standing = new Set<number>();
    for (const op of members) {
      const { by, key, kind, index } = op;
      const vouched = by === 0 || members.some((q) => (q.kind === "add" || q.kind === "restore") &&
        q.key === by && past[index].has(q.index) && standing.has(q.index));
      const hit = !(kind === "remove" && by === key) && hits.some((h) => h.key === by && h.index !== index &&
        !past[index].has(h.index) && !past[h.index].has(index));
      if (vouched && !hit) standing.add(index);
    }

    const rejected = ops.flatMap(({ index, kind, by, key, rules }) => {
      if (derived.valid.has(String(index))) return [];
      if (rules !== undefined) return [[index, "malformed"]];
      if ([...past[index]].some((dep) => ops[dep].rules !== undefined)) return [[index, "unknown_dependency"]];
      if (kind === "genesis") return [[index, "wrong_identity"]];
      const seen = derive(history.filter((_, dep) => past[index].has(dep))).status;
      if (statusOf(seen, by) !== "active") return [[index, "signer_not_active"]];
      if (kind === "add") return [[index, "key_already_known"]];
      if (kind === "remove" && ["active", "suspended"].includes(statusOf(seen, key))) {
        return [[index, "would_leave_no_devices"]];
      }
      return [[index, "malformed"]];
    });
    const dependencies = new Set(members.flatMap(({ deps }) => deps));
    return { name, ops, expected: {
      statuses: [0, 1, 2, 3].map((key) => statusOf(derived.status, key)),
      heads: members.map(({ index }) => index).filter((index) => !dependencies.has(index)),
      degraded: members.map(({ index }) => index).filter((index) => !standing.has(index)),
      rejected,
    } };
  } catch (error) {
    if (!(error instanceof RulesTooNew)) throw error;
    return { name, ops, expected: { frozen: true } };
  }
}

const named = [
  fixture("self-removal races an outgoing removal", [g, b, c, ["remove", 1, 1, [2]], counter]),
  fixture("signer has not seen its own add", [g, b, ["remove", 1, 0, [0]], ["remove", 0, 1, [1]]]),
  fixture("concurrent same-target removals", [g, b, c, ["remove", 0, 2, [2]], ["remove", 1, 2, [2]]]),
  fixture("add chain races two removals", [g, b, ["add", 1, 2, [1]], ["remove", 0, 1, [1]], ["remove", 2, 0, [2]]]),
  fixture("add born suspended", [g, b, ["add", 1, 2, [1]], ["remove", 0, 1, [1]]]),
  fixture("clean resolver vouches for a concurrent add", [g, b, ["add", 1, 2, [1]], ["remove", 0, 1, [1]], ["restore", 0, 2, [2, 3]]]),
  fixture("remover saw the add", [g, b, ["add", 1, 2, [1]], ["remove", 0, 1, [2]]]),
  fixture("thief omitted removal", [g, b, c, evict, ["add", 1, 3, [2]], ["remove", 1, 2, [2]]]),
  fixture("thief saw removal", [g, b, c, evict, ["remove", 1, 2, [3]]]),
  fixture("thief spawned key has no standing", [g, b, c, evict, ["add", 1, 3, [2]], ["remove", 3, 0, [4]]]),
  fixture("thief cannot undo removal", [g, b, c, evict, counter]),
  fixture("two-device conflict freezes sharing", [g, b, ["remove", 0, 1, [1]], ["remove", 1, 0, [1]]]),
  fixture("two stolen keys cannot take over", [g, b, c, evict, ["remove", 0, 2, [3]], counter, ["remove", 2, 0, [2]]]),
  fixture("resolver restores", [g, b, c, evict, counter, ["restore", 2, 0, [3, 4]]]),
  fixture("resolver removes", [g, b, c, evict, counter, ["remove", 2, 1, [3, 4]]]),
  fixture("resolver misses a cause", [g, b, c, evict, counter, ["restore", 2, 0, [3]]]),
  fixture("resolver loses standing", [g, b, c, evict, counter, ["restore", 2, 0, [3, 4]], ["remove", 1, 2, [2]]]),
  fixture("concurrent thief add is not absent", [g, b, c, evict, counter, ["restore", 2, 0, [3, 4]], ["add", 1, 3, [2]]]),
  fixture("restored signer has standing", [g, b, c, evict, counter, ["restore", 2, 0, [3, 4]], ["remove", 0, 1, [5]]]),
  fixture("empty fallback", [g, b, ["remove", 0, 0, [1]], ["remove", 1, 1, [1]]]),
  fixture("stale deps only freeze", [g, b, c, ["add", 0, 3, [2]], evict, ["remove", 1, 0, [1]]]),
  fixture("id independence with equivalent genesis", [g, g, ["add", 0, 1, [1]], ["remove", 0, 1, [2]]]),
  fixture("foreign genesis is not selected", [["genesis", 2, 2, []], g, ["add", 0, 1, [1]]]),
  fixture("newer rules from a live key", [g, b, ["remove", 0, 1, [1], 2], ["remove", 1, 0, [2]]]),
  fixture("newer rules from a suspended key", [g, b, ["remove", 0, 1, [1]], ["remove", 1, 0, [1]], ["remove", 1, 0, [1], 2]]),
  fixture("newer rules from a removed key hold dependents", [g, b, ["remove", 0, 1, [1]], ["remove", 1, 0, [2], 2], ["add", 0, 3, [3]]]),
];

let seed = 0x3c997f1;
const random = (bound: number) => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % bound;
};
const kinds = ["add", "remove", "restore"] as const;
const cases = Array.from({ length: 2000 }, (_, trial) => {
  const steps: Step[] = [g];
  const length = 1 + random(8);
  while (steps.length < length) {
    const deps = Array.from({ length: steps.length }, (_, i) => i).filter(() => random(3) === 0);
    if (!deps.length) deps.push(random(steps.length));
    steps.push([kinds[random(kinds.length)], random(4), random(4), deps, random(19) === 0 ? 2 : undefined]);
  }
  return fixture(`seeded ${trial}`, steps);
});
const properties: unknown[] = [];
const tally = emptyTally();
let p5 = 0;
let p6 = 0;
await enumerate(async (history) => {
  const index = new Map(history.map((op, i) => [op.id, i]));
  const steps: Step[] = history.map(({ kind, by, key, deps }) => [kind, by, key, deps.map((id) => index.get(id)!)]);
  const past: Set<number>[] = [];
  for (const [, , , deps] of steps) past.push(new Set(deps.flatMap((dep) => [dep, ...past[dep]])));
  const sequential = (members: Iterable<number>) => {
    const statuses = Array<string>(KEYS).fill("absent");
    for (const i of members) {
      const [kind, , key] = steps[i];
      if (kind === "genesis" || kind === "add") statuses[key] = "active";
      if (kind === "remove") statuses[key] = "removed";
    }
    return statuses;
  };
  const calm = steps.every(([kind, by, key], i) => {
    if (i === 0) return true;
    const seen = sequential([...past[i]].sort((a, b) => a - b));
    if (kind === "restore" || seen[by] !== "active") return false;
    if (kind === "add" && seen[key] !== "absent") return false;
    if (kind === "remove" && (seen[key] !== "active" || !seen.some((s, k) => k !== key && s === "active"))) return false;
    return !steps.some(([q, , target], j) => i !== j && q === "remove" && target === by && !past[i].has(j) && !past[j].has(i));
  });
  const sequentialStatuses = sequential(steps.keys());
  if (calm && sequentialStatuses.includes("active")) {
    properties.push({ ...fixture(`P6 calm history ${++p6}`, steps), p6: [...sequentialStatuses, "absent"] });
  }
  for (let stolen = 0; stolen < KEYS && steps.length > 2; stolen++) {
    const thief = new Set([stolen]);
    let known: Set<number>;
    for (;;) {
      const before = thief.size;
      known = new Set([0]);
      steps.forEach(([kind, by], i) => {
        if (kind !== "genesis" && !thief.has(by)) {
          known.add(i);
          for (const ancestor of past[i]) known.add(ancestor);
        }
      });
      for (let key = 1; key < KEYS; key++) {
        const adds = steps.flatMap(([kind, , target], i) => kind === "add" && key === target ? [i] : []);
        if (adds.length && adds.every((i) => thief.has(steps[i][1]) && !known.has(i))) thief.add(key);
      }
      if (before === thief.size) break;
    }
    if (known.size === steps.length || steps.some(([kind, by, key], i) =>
      (kind === "add" && thief.has(by) && !thief.has(key) && !known.has(i)) ||
      (i > 0 && by !== 0 && !thief.has(by) && ![...past[i]].some((j) => steps[j][0] === "add" && steps[j][2] === by)))) continue;
    const baseline = derive(history.filter((_, i) => known.has(i)));
    if (statusOf(baseline.status, stolen) !== "removed") continue;
    properties.push({ ...fixture(`P5 containment ${++p5}`, steps), p5: { stolen, known: [...known] } });
  }
  return { status: [], frozen: false, rules: 1 };
}, { maxOps: 4, only: new Set() }, tally);
if (p5 !== 96 || p6 !== 129) throw new Error(`unexpected property coverage: P5 ${p5}, P6 ${p6}`);
writeFileSync(new URL("../../../rust/fixtures/devices/authority-v1.json", import.meta.url),
  `[\n${[...named, ...cases, ...properties].map((row) => JSON.stringify(row)).join(",\n")}\n]\n`);
