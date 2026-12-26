// exhaustive and random checker for the group log rules (GROUP-LOG-SPEC). not production code.
// every case is a fixed start (a founder and three people in some roles) followed by up to
// --ops=N operations that each build on any earlier point, so every concurrency and every
// backdated op among them is covered. --random=N adds N random longer histories.
//
// needs node 22.18 or newer: node tools/seal-model/group-check.ts
// flags: --ops=N (default 3), --random=N (default 20000), --variant=flat-both|flat-senior.

import { ADMIN, Log, MEMBER, NONE, OWNER, outranks, ROLE, type Op, type Variant } from "./group.ts";

const PEOPLE = 4;

const add = (on: number, at: number): Op => ({ kind: "add", by: 0, on, deps: [at] });
const role = (on: number, r: number, at: number): Op => ({ kind: "role", by: 0, on, role: r, deps: [at] });
const create: Op = { kind: "create", by: 0, on: 0, deps: [] };

/** person 0 founded the group and added 1, 2 and 3 in turn. */
function start(...roles: number[]): Op[] {
  const ops: Op[] = [create, add(1, 0), add(2, 1), add(3, 2)];
  roles.forEach((r, p) => { if (r > MEMBER) ops.push(role(p + 1, r, ops.length - 1)); });
  return ops;
}

const STARTS: readonly (readonly [string, Op[]])[] = [
  ["members", start(MEMBER, MEMBER, MEMBER)],
  ["two admins", start(ADMIN, ADMIN, MEMBER)],
  ["two owners", start(OWNER, OWNER, MEMBER)],
  ["owner and admin", start(OWNER, ADMIN, MEMBER)],
];

/** every op anyone could honestly sign on top of the points `deps`. */
function choices(ops: readonly Op[], deps: number[], variant: Variant): Op[] {
  const log = new Log(ops, PEOPLE, variant);
  const mask = deps.reduce((set, d) => set | log.past[d] | (1 << d), 0);
  const seen = log.resolve(mask).state;
  const out: Op[] = [];
  const offer = (o: Op) => {
    const next = new Log([...ops, o], PEOPLE, variant);
    if (next.permitted(seen, ops.length)) out.push(o);
  };
  for (let by = 0; by < PEOPLE; by++) {
    if (seen[by].role === NONE) continue;
    offer({ kind: "leave", by, on: by, deps });
    for (let on = 0; on < PEOPLE; on++) {
      if (on !== by) {
        offer({ kind: "add", by, on, deps });
        offer({ kind: "remove", by, on, deps });
      }
      for (const r of [MEMBER, ADMIN, OWNER]) offer({ kind: "role", by, on, role: r, deps });
    }
  }
  return out;
}

/** antichains of earlier ops: where a new op can build. */
function points(ops: readonly Op[]): number[][] {
  const log = new Log(ops, PEOPLE);
  const out: number[][] = [];
  const grow = (from: number, held: number[]) => {
    for (let i = from; i < ops.length; i++) {
      if (held.some((h) => !log.concurrent(h, i))) continue;
      out.push([...held, i]);
      grow(i + 1, [...held, i]);
    }
  };
  grow(0, []);
  return out;
}

const full = (ops: readonly Op[]) => (1 << ops.length) - 1;
const show = (ops: readonly Op[], from: number) => ops.map((o, i) =>
  i < from ? "" : `${i}: ${o.by} ${o.kind}${o.kind === "leave" || o.kind === "create" ? "" : ` ${o.on}`}${o.role ? ` ${ROLE[o.role]}` : ""} after [${o.deps}]`)
  .filter(Boolean).join("; ");
const roles = (log: Log, mask: number) => log.resolve(mask).state.map((r, p) => `${p}:${ROLE[r.role]}`).join(" ");

type Failures = Map<string, { count: number; size: number; note: string }>;

function check(ops: readonly Op[], base: number, variant: Variant, failures: Failures) {
  const log = new Log(ops, PEOPLE, variant);
  const all = full(ops);
  const now = log.resolve(all);
  const fail = (property: string, note: string) => {
    const found = failures.get(property);
    const next = { count: (found?.count ?? 0) + 1, size: ops.length, note: `${note} (start of ${base})\n      ${show(ops, 4)}\n      => ${roles(log, all)}` };
    failures.set(property, found && found.size <= ops.length ? { ...found, count: next.count } : next);
  };

  // consistent: every decision still holds against the final set of counted ops
  if (!variant.flat) {
    const effective = [...now.effective];
    ops.forEach((o, i) => {
      const seen = log.resolve(log.past[i]).state;
      if (o.kind === "create" || !log.permitted(seen, i)) return;
      if (log.counts(i, effective.filter((j) => j !== i)) !== now.effective.has(i)) fail("consistent", `op ${i}`);
    });
  }

  // the founder changes only by their own hand
  if (now.state[0].role !== OWNER && !ops.some((o) => o.by === 0 && o.on === 0 && o.kind !== "create")) {
    fail("founder", "the founder was changed by somebody else");
  }

  // the newest op, taken away again: what did it change?
  const last = ops.length - 1;
  if (last < base) return;
  const o = ops[last];
  const without = new Log(ops.slice(0, last), PEOPLE, variant).resolve(full(ops.slice(0, last)));
  // the rest is about acting on others: lowering yourself is always your right
  const selfOnly = o.kind === "leave" || (o.kind === "role" && o.on === o.by);
  const concurrentRemoval = [...without.effective].some((j) => {
    const r = ops[j];
    return log.concurrent(j, last) && r.on === o.by && r.by !== o.by &&
      (r.kind === "remove" || (r.kind === "role" && !without.state[o.by].role));
  });
  // final: what the removed actor signs without having seen its removal changes nothing
  if (!selfOnly && concurrentRemoval && now.state.some((r, p) => r.role !== without.state[p].role)) {
    fail("final", `op ${last} by a removed actor changed the state (was ${without.state.map((r, p) => `${p}:${ROLE[r.role]}`).join(" ")})`);
  }
  // sticks: nothing its target signs makes a counted removal stop counting
  for (const j of without.effective) {
    const r = ops[j];
    if (!selfOnly && (r.kind === "remove" || r.kind === "role") && r.on === o.by && r.by !== o.by && !now.effective.has(j)) {
      fail("sticks", `op ${last} by the target undid op ${j}`);
    }
  }
  // seniors: nobody is changed by someone below them (your own leaving may undo your own acts)
  without.state.forEach((rank, p) => {
    if (!selfOnly && p !== o.by && outranks(rank, without.state[o.by]) && now.state[p].role !== rank.role && !variant.flat) {
      fail("seniors", `op ${last} by ${o.by} changed ${p}, who is above`);
    }
  });
}

function enumerate(ops: Op[], base: number, more: number, variant: Variant, failures: Failures): number {
  let checked = 0;
  for (const deps of points(ops)) {
    // histories that differ only in the order independent ops are listed are the same history
    const previous = ops.length > base ? ops[ops.length - 1] : undefined;
    for (const o of choices(ops, deps, variant)) {
      if (previous && !deps.includes(ops.length - 1) && JSON.stringify(o) < JSON.stringify(previous)) continue;
      ops.push(o);
      check(ops, base, variant, failures);
      checked++;
      if (more > 1) checked += enumerate(ops, base, more - 1, variant, failures);
      ops.pop();
    }
  }
  return checked;
}

function random(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a * 48271) % 2147483647;
    return a % n;
  };
}

const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const more = Number(flag("ops") ?? 3);
const walks = Number(flag("random") ?? 20_000);
const named = flag("variant");
const variant: Variant = named === "flat-both" ? { flat: "both-apply" } : named === "flat-senior" ? { flat: "senior-wins" } : {};

let failed = false;
for (const [name, ops] of STARTS) {
  const failures: Failures = new Map();
  const checked = enumerate([...ops], ops.length, more, variant, failures);
  console.log(`${name}: ${checked} histories of up to ${more} ops: ${failures.size ? `FAILS ${[...failures.keys()].join(", ")}` : "ok"}`);
  for (const [property, { count, note }] of failures) console.log(`  ${property} (${count}): ${note}`);
  failed ||= failures.size > 0;
}
const next = random(7);
const failures: Failures = new Map();
for (let w = 0; w < walks; w++) {
  const [, from] = STARTS[next(STARTS.length)];
  const ops = [...from];
  const length = from.length + 4 + next(6);
  while (ops.length < length) {
    const all = points(ops.slice(0, ops.length));
    // mostly build near the tip, sometimes far back
    const deps = next(3) === 0 ? all[next(all.length)] : [ops.length - 1 - next(Math.min(3, ops.length))];
    const options = choices(ops, deps, variant);
    if (!options.length) continue;
    ops.push(options[next(options.length)]);
    check(ops, from.length, variant, failures);
  }
}
console.log(`random: ${walks} histories of 4 to 9 ops: ${failures.size ? `FAILS ${[...failures.keys()].join(", ")}` : "ok"}`);
for (const [property, { count, note }] of failures) console.log(`  ${property} (${count}): ${note}`);
process.exitCode = failed || failures.size ? 1 : 0;
