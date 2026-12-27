// exhaustive small-scope checker for the device authority rule (AUTH-DESIGN). not production code.
// enumerates every op dag with up to --max ops (default 5) over 3 keys (kinds, signers, targets and dependency
// antichains; cases that differ only by the order of independent ops are pruned), derives each in several delivery
// orders and checks P1 to P8. flags: --max=N --workers=N --only=P1,P5 --exact=N, and for larger random cases
// --random=COUNT --keys=N --ops=N --seed=N. design-time variant: --no-fallback (drops the empty-set fallback, P4 fails).
// needs node 22.18 or newer (runs the typescript directly): node tools/authority-model/check.ts

import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { derive, RulesTooNew, V1, type Kind, type Op, type Status, type Variant } from "./model.ts";

export let KEYS = 3;
export const setKeys = (n: number) => { KEYS = n; };
export interface Result { readonly status: readonly Status[]; readonly frozen: boolean; readonly rules: number; readonly retired: boolean }
/** `salt` renames ids (and any other incidental detail) so a derivation cannot rely on them. */
export type Deriver = (ops: readonly Op[], salt: number) => Result | Promise<Result>;

export const modelDeriver = (variant: Variant = V1): Deriver => (ops, salt) => {
  const rename = (id: string) => (salt === 0 ? id : `${String.fromCharCode(122 - salt)}${id}`.split("").reverse().join(""));
  try {
    const d = derive(ops.map((op) => ({ ...op, id: rename(op.id), deps: op.deps.map(rename) })), variant);
    return { status: Array.from({ length: KEYS }, (_, k) => d.status.get(k) ?? "absent"), frozen: false, rules: d.rules, retired: d.retired };
  } catch (error) {
    if (error instanceof RulesTooNew) return { status: [], frozen: true, rules: 1, retired: false };
    throw error;
  }
};

export const PROPERTIES = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"] as const;
export type Property = typeof PROPERTIES[number];

export const show = (S: readonly Op[]) => S.map((op, i) =>
  `${op.id} ${op.kind}${op.kind === "genesis" ? "" : ` ${op.by}->${op.key}`} deps[${op.deps.join(",")}]${op.rules ? ` rules ${op.rules}` : ""}${i === 0 ? "" : ""}`).join("; ");
export const showResult = (r: Result) => (r.frozen ? "frozen" : `${r.retired ? "retired " : ""}${r.status.map((s, k) => `${k}:${s}`).join(" ")}`);

const same = (a: Result, b: Result) => a.frozen === b.frozen && a.retired === b.retired && a.rules === b.rules && a.status.join() === b.status.join();
const active = (r: Result, k: number) => r.status[k] === "active";
const op = (id: string, kind: Kind, by: number, key: number, deps: readonly string[], rules?: number): Op =>
  ({ id, kind, by, key, deps, ...(rules ? { rules } : {}) });

export interface Failure { readonly property: Property; readonly size: number; readonly ops: readonly Op[]; readonly note: string }
export interface Tally {
  checked: number;
  derivations: number;
  failures: Map<Property, { count: number; first: Failure }>;
  /** how often each premise was actually met, so an "ok" is not a vacuous one. */
  applicable: { P5: number; P6: number; P7: number; P7r: number };
}

/** per-case structure: strict ancestors as index sets. */
function ancestry(S: readonly Op[]): number[][] {
  const index = new Map(S.map((o, i) => [o.id, i]));
  const past: number[][] = [];
  S.forEach((o, i) => {
    const set = new Set<number>();
    for (const dep of o.deps) { const j = index.get(dep)!; set.add(j); for (const a of past[j]) set.add(a); }
    past[i] = [...set];
  });
  return past;
}

/** sequential reference semantics for calm sets: added keys are active, removed keys are removed. */
function oracle(S: readonly Op[], members: readonly number[]): Status[] {
  const status: Status[] = Array(KEYS).fill("absent");
  for (const i of members) {
    const o = S[i];
    if ((o.kind === "genesis" || o.kind === "add") && status[o.key] === "absent") status[o.key] = "active";
  }
  for (const i of members) if (S[i].kind === "remove") status[S[i].key] = "removed"; // removal is final
  return status;
}

/** P6 premise: honest ops with real deps, nobody removed concurrently with its own activity, nothing restored. */
function calm(S: readonly Op[], past: number[][]): boolean {
  for (let i = 1; i < S.length; i++) {
    const o = S[i];
    const seen = oracle(S, past[i]);
    if (o.kind === "restore" || seen[o.by] !== "active") return false;
    if (o.kind === "add" && seen[o.key] !== "absent") return false;
    if (o.kind === "remove" && (seen[o.key] !== "active" || !seen.some((s, k) => s === "active" && k !== o.key))) return false;
    for (let j = 1; j < S.length; j++) {
      const concurrent = j !== i && !past[i].includes(j) && !past[j].includes(i);
      if (concurrent && S[j].kind === "remove" && S[j].key === o.by) return false;
    }
  }
  return oracle(S, S.map((_, i) => i)).some((s) => s === "active");
}

async function checkCase(
  S: readonly Op[], chain: readonly Result[], d: Deriver, tally: Tally, only: ReadonlySet<Property>,
): Promise<void> {
  const n = S.length;
  const now = chain[n - 1];
  const past = ancestry(S);
  const derived = async (ops: readonly Op[], salt = 0) => { tally.derivations++; return d(ops, salt); };
  const fail = (property: Property, note: string, ops: readonly Op[] = S) => {
    if (!only.has(property)) return;
    const entry = tally.failures.get(property);
    if (entry === undefined) tally.failures.set(property, { count: 1, first: { property, size: ops.length, ops, note } });
    else {
      entry.count++;
      if (ops.length < entry.first.size) entry.first = { property, size: ops.length, ops, note };
    }
  };
  const want = (property: Property) => only.has(property);
  const children = (i: number) => S.some((o) => o.deps.includes(S[i].id));

  if (want("P9") && now.retired !== derive(S).retired) {
    fail("P9", `retired=${now.retired} disagrees with retirement standing in the reference model`);
  }

  // P1 determinism: reversed, rotated with a duplicate, and with every id renamed.
  if (want("P1") && n > 1) {
    const variants: [string, Op[], number][] = [
      ["reversed", [...S].reverse(), 0],
      ["rotated with duplicate", [...S.slice(2), S[0], S[1], S[1]], 0],
      ["ids renamed", [...S].reverse(), 1],
    ];
    for (const [name, ops, salt] of variants) {
      const other = await derived(ops, salt);
      if (!same(now, other)) fail("P1", `${name}: ${showResult(now)} vs ${showResult(other)}`);
    }
  }

  // P4 never-zero: some key is active or suspended (a frozen identity is allowed, a dead one is not).
  if (want("P4") && !now.frozen && !now.status.some((s) => s === "active" || s === "suspended")) {
    fail("P4", `no active or suspended key: ${showResult(now)}`);
  }

  // P2 monotone safety and P3 no revival, for every way the case could have been built by adding one leaf op last.
  for (let i = 1; i < n && (want("P2") || want("P3")); i++) {
    if (children(i)) continue;
    const rest = S.filter((_, j) => j !== i);
    const before = i === n - 1 ? chain[n - 2] : await derived(rest);
    const added = S[i];
    for (let k = 0; k < KEYS; k++) {
      const gained = active(now, k) && !active(before, k);
      const allowed = (added.kind === "add" || added.kind === "restore") && added.key === k &&
        (added.kind === "add" || before.status[k] === "suspended");
      if (gained && !allowed) fail("P2", `adding ${added.id} activated key ${k}: ${showResult(before)} -> ${showResult(now)}`);
      if (before.status[k] === "removed" && now.status[k] === "active") {
        fail("P3", `adding ${added.id} revived key ${k}: ${showResult(before)} -> ${showResult(now)}`);
      }
      // a removed key can only turn into suspended because a removal arrived (a dispute was discovered).
      if (before.status[k] === "removed" && now.status[k] === "suspended" && added.kind !== "remove") {
        fail("P3", `adding ${added.id} (not a removal) suspended removed key ${k}`);
      }
      if (before.status[k] === "suspended" && now.status[k] === "absent") fail("P3", `key ${k} vanished`);
    }
  }

  // P5 thief containment: one stolen key t, plus the keys only unseen thief ops add. ops signed by the thief that no
  // honest op saw ("unseen") are arbitrary: any deps, any kind. honest ops are real: signed by a key that exists in
  // their past. (a case with an op nobody could have signed is not a case of this adversary.)
  for (let t = 0; t < KEYS && want("P5") && n > 2; t++) {
    const thief = new Set([t]);
    let known = new Set<number>();
    for (let grew = true; grew;) {
      grew = false;
      known = new Set<number>([0]);
      S.forEach((o, i) => { if (!thief.has(o.by) && o.kind !== "genesis") { known.add(i); past[i].forEach((a) => known.add(a)); } });
      for (let k = 0; k < KEYS; k++) {
        const adds = S.flatMap((o, i) => (o.kind === "add" && o.key === k ? [i] : []));
        if (!thief.has(k) && k !== S[0].key && adds.length > 0 && adds.every((i) => thief.has(S[i].by) && !known.has(i))) { thief.add(k); grew = true; }
      }
    }
    const exists = (key: number, i: number) => key === S[0].key || past[i].some((j) => S[j].kind === "add" && S[j].key === key);
    // a thief cannot add a key it does not hold unless an honest op saw that add (the new key signs its own consent).
    const forged = S.some((o, i) => o.kind === "add" && thief.has(o.by) && !thief.has(o.key) && !known.has(i));
    if (known.size === n || forged || S.some((o, i) => i > 0 && !thief.has(o.by) && !exists(o.by, i))) continue;
    const kept = S.filter((_, i) => known.has(i));
    const baseline = await derived(kept);
    if (baseline.status[t] !== "removed") continue; // the honest side did not remove t (or it did not take effect alone)
    tally.applicable.P5++;
    if (active(now, t)) fail("P5", `thief key ${t} active again: baseline ${showResult(baseline)} -> ${showResult(now)}`);
    for (let k = 0; k < KEYS; k++) {
      if (active(now, k) && !active(baseline, k)) fail("P5", `key ${k} active only because of unseen thief ops (thief ${t}): baseline ${showResult(baseline)} -> ${showResult(now)}`);
    }
  }

  // P6 honest liveness: a calm history derives exactly what applying its ops one after another gives.
  if (want("P6") && calm(S, past)) {
    tally.applicable.P6++;
    const expected = oracle(S, S.map((_, i) => i));
    if (expected.join() !== now.status.join()) fail("P6", `calm history derived ${showResult(now)}, sequential result ${expected.map((s, k) => `${k}:${s}`).join(" ")}`);
  }

  // P7 resolver: a clean active key that has seen everything resolves a suspended key. a concurrent op by another
  // suspended key cannot undo that, except by a removal that hits the resolver, the resolved key or the keys that
  // added them: that only re-freezes (checked as: it never activates anything), the cost P7 documents.
  if (want("P7") && !now.frozen) {
    const heads = S.filter((_, i) => !children(i)).map((o) => o.id);
    const lineage = (key: number) => {
      const seen = new Set([key]);
      for (let grew = true; grew;) {
        grew = false;
        for (const o of S) if ((o.kind === "add" || o.kind === "restore") && seen.has(o.key) && !seen.has(o.by)) { seen.add(o.by); grew = true; }
      }
      return seen;
    };
    for (let z = 0; z < KEYS; z++) {
      if (now.status[z] !== "suspended") continue;
      for (let c = 0; c < KEYS; c++) {
        if (!active(now, c) || S.some((o) => o.kind === "remove" && o.key === c)) continue;
        const reach = new Set([...lineage(c), ...lineage(z)]);
        for (const kind of ["restore", "remove"] as const) {
          const q = op("q", kind, c, z, heads);
          const expected = kind === "restore" ? "active" : "removed";
          const after = await derived([...S, q]);
          tally.applicable.P7r++;
          if (after.status[z] !== expected || !active(after, c)) {
            fail("P7", `${kind} of ${z} by clean key ${c}: ${showResult(now)} -> ${showResult(after)}`, [...S, q]);
            continue;
          }
          for (let by = 0; by < KEYS; by++) {
            if (now.status[by] !== "suspended" || by === z) continue; // z is the key the resolver vouches for
            const xs: Op[] = [];
            for (const xkind of ["add", "remove", "restore"] as const) {
              for (let key = 0; key < KEYS; key++) {
                for (let mask = 1; mask < 1 << n; mask++) {
                  const ids = S.filter((_, i) => mask >> i & 1).map((o) => o.id);
                  if (ids.some((id) => ids.some((other) => other !== id && past[S.findIndex((o) => o.id === id)].includes(S.findIndex((o) => o.id === other))))) continue;
                  // a thief cannot add a key that exists: the add needs that key's own signature.
                  if (xkind === "add" && now.status[key] !== "absent") continue;
                  xs.push(op("x", xkind, by, key, ids));
                }
              }
            }
            // big cases (random mode) sample the interfering ops instead of trying all of them.
            const stride = Math.max(1, Math.floor(xs.length / 60));
            for (let at = n % stride; at < xs.length; at += stride) {
              const x = xs[at];
              tally.applicable.P7++;
              const both = await derived([...S, q, x]);
              const refreezes = x.kind === "remove" && reach.has(x.key);
              if (!refreezes && both.status[z] !== expected) {
                fail("P7", `${x.kind} ${by}->${x.key} by a suspended key concurrent with the ${kind} undid it: ${showResult(after)} -> ${showResult(both)}`, [...S, q, x]);
              }
              for (let k = 0; k < KEYS; k++) {
                const born = k === x.key && (x.kind === "add" || x.kind === "restore");
                if (active(both, k) && !active(after, k) && !born) fail("P7", `${x.kind} ${by}->${x.key} activated key ${k}: ${showResult(after)} -> ${showResult(both)}`, [...S, q, x]);
              }
            }
          }
        }
      }
    }
  }

  // P8 versioning: an op needing newer rules is held back; it freezes the replica only when its signer is live.
  if (want("P8") && n <= 4) {
    for (let i = 1; i < n; i++) {
      const marked = S.map((o, j) => (j === i ? { ...o, rules: 2 } : o));
      const frozen = await derived(marked);
      const droppedIdx = new Set([i]);
      S.forEach((_, j) => { if (past[j].some((a) => droppedIdx.has(a))) droppedIdx.add(j); });
      const rest = await derived(S.filter((_, j) => !droppedIdx.has(j)));
      const expectFrozen = rest.status[S[i].by] === "active" || rest.status[S[i].by] === "suspended";
      if (frozen.frozen !== expectFrozen) fail("P8", `op ${S[i].id} with rules 2: frozen=${frozen.frozen}, expected ${expectFrozen}`, marked);
      if (!frozen.frozen && frozen.rules !== 1) fail("P8", "result lost its rules number", marked);
      if (!frozen.frozen && !same(frozen, rest)) fail("P8", `held op changed the rest: ${showResult(rest)} vs ${showResult(frozen)}`, marked);
    }
  }
}

const KINDS: Kind[] = ["add", "remove", "restore", "retire"];
const code = (o: { kind: Kind; by: number; key: number }, mask: number) =>
  (((KINDS.indexOf(o.kind) * KEYS + o.by) * KEYS + o.key) << 5) | mask;

/** every canonical op that can follow `S`: antichain dependency sets, independent neighbours in code order. */
function* next(S: readonly Op[], past: number[][]): Generator<Op> {
  const n = S.length;
  const masks = past.map((a) => a.reduce((m, i) => m | 1 << i, 0));
  for (let mask = 1; mask < 1 << n; mask++) {
    let antichain = true;
    for (let i = 0; i < n && antichain; i++) if ((mask >> i & 1) && (masks[i] & mask)) antichain = false;
    if (!antichain) continue;
    for (const kind of KINDS) for (let by = 0; by < KEYS; by++) for (let key = 0; key < KEYS; key++) {
      if (kind === "retire" && key !== 0) continue;
      const fresh = { kind, by, key };
      if (n >= 2 && !(mask >> (n - 1) & 1)) {
        const prev = S[n - 1];
        const prevMask = prev.deps.reduce((m, id) => m | 1 << S.findIndex((o) => o.id === id), 0);
        if (code(prev, prevMask) > code(fresh, mask)) continue;
      }
      yield op(`o${n}`, kind, by, key, S.filter((_, i) => mask >> i & 1).map((o) => o.id));
    }
  }
}

export interface Options { maxOps: number; exact?: number; only: ReadonlySet<Property> }

/** depth first over canonical cases; `shard` splits the cases of three ops (genesis plus two) between workers. */
export async function enumerate(
  d: Deriver, options: Options, tally: Tally, shard?: { index: number; count: number },
): Promise<void> {
  const genesis = op("o0", "genesis", 0, 0, []);
  let prefixes = 0;
  async function visit(S: Op[], chain: Result[], owned: boolean): Promise<void> {
    const size = S.length;
    if (size === 3 && shard !== undefined) owned = prefixes++ % shard.count === shard.index;
    else if (size < 3 && shard !== undefined) owned = shard.index === 0;
    if (owned && (options.exact === undefined || options.exact === size)) {
      tally.checked++;
      await checkCase(S, chain, d, tally, options.only);
    }
    if (size >= options.maxOps) return;
    for (const o of next(S, ancestry(S))) {
      const extended = [...S, o];
      tally.derivations++;
      await visit(extended, [...chain, await d(extended, 0)], owned);
    }
  }
  tally.derivations++;
  await visit([genesis], [await d([genesis], 0)], true);
}

export const emptyTally = (): Tally => ({
  checked: 0, derivations: 0, failures: new Map(), applicable: { P5: 0, P6: 0, P7: 0, P7r: 0 },
});

export interface RandomOptions { count: number; keys: number; ops: number; seed: number }

/** random larger cases (more keys and ops than the exhaustive scope); ops are mostly valid in the view they name. */
export async function randomRun(d: Deriver, options: Options, random: RandomOptions, tally: Tally): Promise<void> {
  let state = random.seed >>> 0;
  const rand = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
  const pick = <T,>(items: readonly T[]) => items[rand(items.length)];
  for (let i = 0; i < random.count; i++) {
    const S: Op[] = [op("o0", "genesis", 0, 0, [])];
    const chain: Result[] = [await d(S, 0)];
    while (S.length < random.ops) {
      const n = S.length;
      const past = ancestry(S);
      const deps = new Set<number>([n - 1 - (rand(3) === 0 ? rand(n) % n : 0)]);
      if (rand(2) === 0) deps.add(rand(n));
      const chosen = [...deps].filter((a) => ![...deps].some((b) => b !== a && past[b].includes(a)));
      const seen = new Set<number>(chosen.flatMap((a) => [a, ...past[a]]));
      const view = await d(S.filter((_, j) => seen.has(j)), 0);
      const live = view.status.flatMap((s, k) => (s === "active" ? [k] : []));
      const dead = view.status.flatMap((s, k) => (s === "suspended" ? [k] : []));
      const fresh = view.status.flatMap((s, k) => (s === "absent" ? [k] : []));
      const wild = rand(8) === 0;
      let kind: Kind = pick(["add", "remove", "remove", "restore", "retire"] as const);
      if (kind === "add" && fresh.length === 0) kind = "remove";
      if (kind === "restore" && dead.length === 0) kind = "remove";
      const by = wild || live.length === 0 ? rand(random.keys) : pick(live);
      const pool = kind === "add" ? fresh : kind === "restore" ? dead : kind === "retire" ? [0] : [...live, ...dead];
      const key = wild || pool.length === 0 ? rand(random.keys) : pick(pool);
      S.push(op(`o${n}`, kind, by, key, chosen.map((j) => S[j].id)));
      chain.push(await d(S, 0));
    }
    for (let size = 1; size <= S.length; size++) {
      // every prefix is a valid case (ops are in causal order); the full case and a few prefixes are enough.
      if (size < S.length && size !== S.length - 1 && size !== 5) continue;
      tally.checked++;
      await checkCase(S.slice(0, size), chain.slice(0, size), d, tally, options.only);
    }
  }
}

export function report(
  tally: Tally, seconds: number, label: string, checked: ReadonlySet<Property> = new Set(PROPERTIES),
): string {
  const lines = [`${label}: ${tally.checked} cases checked, ${tally.derivations} derivations, ${seconds.toFixed(1)}s`,
    `  premises met: P5 ${tally.applicable.P5} (stolen key removed, unseen thief ops present), P6 ${tally.applicable.P6} calm histories, ` +
    `P7 ${tally.applicable.P7r} resolutions and ${tally.applicable.P7} interfering ops`];
  for (const property of PROPERTIES) {
    const entry = tally.failures.get(property);
    lines.push(entry !== undefined ?
      `  ${property}: VIOLATED in ${entry.count} cases; smallest (${entry.first.size} ops): ${show(entry.first.ops)}\n      ${entry.first.note}` :
      `  ${property}: ${checked.has(property) ? "ok" : "not checked in this run"}`);
  }
  return lines.join("\n");
}

export function mergeTallies(total: Tally, part: Tally): void {
  total.checked += part.checked;
  total.derivations += part.derivations;
  for (const key of Object.keys(total.applicable) as (keyof Tally["applicable"])[]) total.applicable[key] += part.applicable[key];
  for (const [property, entry] of part.failures) {
    const have = total.failures.get(property);
    if (have === undefined) total.failures.set(property, { ...entry });
    else {
      have.count += entry.count;
      if (entry.first.size < have.first.size) have.first = entry.first;
    }
  }
}

function parse(argv: readonly string[]) {
  let maxOps = 5;
  let exact: number | undefined;
  let workers = 8;
  let variant = V1;
  let random: RandomOptions | undefined;
  const only = new Set<Property>(PROPERTIES);
  const numbers = new Map<string, number>();
  for (const arg of argv) {
    const [name, value] = arg.split("=");
    if (name === "--max") maxOps = Number(value);
    else if (name === "--exact") exact = Number(value);
    else if (name === "--workers") workers = Number(value);
    else if (name === "--only") { only.clear(); value.split(",").forEach((p) => only.add(p as Property)); }
    else if (name === "--no-fallback") variant = { ...variant, emptyFallback: false };
    else numbers.set(name, Number(value));
  }
  if (numbers.has("--random")) {
    random = { count: numbers.get("--random")!, keys: numbers.get("--keys") ?? 5, ops: numbers.get("--ops") ?? 9, seed: numbers.get("--seed") ?? 1 };
  }
  return { options: { maxOps, exact, only } as Options, variant, workers, random };
}

if (!isMainThread && workerData?.authorityModelShard) {
  const { shard, options, variant, random } = workerData;
  const tally = emptyTally();
  const o = { ...options, only: new Set<Property>(options.only) };
  if (random) {
    setKeys(random.keys);
    await randomRun(modelDeriver(variant), o, { ...random, count: Math.ceil(random.count / shard.count), seed: random.seed + shard.index * 7919 }, tally);
  } else await enumerate(modelDeriver(variant), o, tally, shard);
  parentPort!.postMessage({ ...tally, failures: [...tally.failures] });
} else if (isMainThread && process.argv[1]?.endsWith("check.ts")) {
  const { options, variant, workers, random } = parse(process.argv.slice(2));
  const start = performance.now();
  const total = emptyTally();
  const parts = await Promise.all(Array.from({ length: workers }, (_, index) => new Promise<Tally>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { authorityModelShard: true, shard: { index, count: workers }, options: { ...options, only: [...options.only] }, variant, random },
    });
    worker.on("message", (m) => resolve({ ...m, failures: new Map(m.failures) }));
    worker.on("error", reject);
  })));
  for (const part of parts) mergeTallies(total, part);
  const label = random ? `authority model v1, random ${random.count} cases, ${random.keys} keys, ${random.ops} ops` : `authority model v1, exhaustive up to ${options.maxOps} ops over ${KEYS} keys`;
  console.log(report(total, (performance.now() - start) / 1000, `${label} ${JSON.stringify(variant)}`, options.only));
}
