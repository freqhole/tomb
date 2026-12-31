// reference model of the seal committer rules R1 to R5 (HP-1, HP-5, HP-6, HP-8). not production code.
// mls is abstract: a commit is a node in a tree (its parent is the epoch it was built on), a device
// holds one node per thread, and it can read an item only from a node on its own chain. commit
// hashes are just an order over sibling nodes; every possible order is explored.
//
// time is abstract: a settle window, a takeover delay and the behind timeout are events that may
// happen at any moment (the checker's --timely mode makes them wait for the network to drain).

/** how many past epochs a device can still read (and, with `revert`, return to). */
export const HORIZON = 2;

export interface Rules {
  /** commits of others are held for the settle window (6.6 R3 as written); off: applied on receipt. */
  readonly hold: boolean;
  /** keep the previous states, and return to one when a smaller sibling commit arrives. */
  readonly revert: boolean;
  /** an own commit competes by hash even before its ack. */
  readonly ownUnacked: boolean;
  /**
   * when a welcome leaves: with its commit (`stage`), at the commit's first ack (`ack`), or once
   * the commit is merged and has settled (`settled`) (HP-8).
   */
  readonly welcome: "stage" | "ack" | "settled";
  /** the other identity's devices rank behind the owner's for an add too (HP-5). */
  readonly foreignAdd: boolean;
  /** an item from a device not (yet) allowed waits instead of being dropped. */
  readonly keepRefused: boolean;
  /** an item from an unknown state waits (and counts as behind) instead of failing as tampered. */
  readonly stateIds: boolean;
  /** a sender seals again what it sent from a state it then abandoned. */
  readonly resend: boolean;
  /** a welcome replaces a held thread when it is ahead, or on the branch with the smaller hash. */
  readonly replaceWelcome: boolean;
  /** an item built on an own unacked commit proves it arrived: it counts as the ack. */
  readonly implicitAck: boolean;
  /** a branch with more commits than the horizon wins over the hash order (others cannot return). */
  readonly deepWins: boolean;
  /** items for a thread this device cannot join, waiting past the timeout, ask to be re-added. */
  readonly askUnjoined: boolean;
  /** a commit that removes a device the receiver still allows waits (no member evicts at will). */
  readonly justifiedRemoves: boolean;
  /** a commit of a sender no longer allowed applies once an allowed sender's item builds on it. */
  readonly vouched: boolean;
  /** nothing is sealed in a tree that holds a device the sender no longer allows. */
  readonly holdSend: boolean;
  /** a message sealed again goes only to devices it was first sealed for (D48: no earlier history). */
  readonly lateNone: boolean;
}

/** contracts 6.6 as written and implemented (rust/src/seal/manager). */
export const CURRENT: Rules = {
  hold: true, revert: false, ownUnacked: false, welcome: "ack", foreignAdd: false,
  keepRefused: false, stateIds: false, resend: false, replaceWelcome: false,
  implicitAck: false, deepWins: false, askUnjoined: false,
  justifiedRemoves: false, vouched: false, holdSend: false, lateNone: false,
};

export const PROPOSED: Rules = {
  hold: false, revert: true, ownUnacked: true, welcome: "ack", foreignAdd: true,
  keepRefused: true, stateIds: true, resend: true, replaceWelcome: true,
  implicitAck: true, deepWins: true, askUnjoined: true,
  justifiedRemoves: true, vouched: true, holdSend: true, lateNone: true,
};

export interface Scenario {
  readonly name: string;
  /** every device, in device-key order; the identity is the first letter. */
  readonly devices: readonly string[];
  /** the allowed set before and after the one device-log change. */
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** devices that never act and never receive (the offline committer). */
  readonly dead?: readonly string[];
  /** a device that may go offline for good at any moment (a committer dying mid-commit). */
  readonly mayDie?: string;
  readonly rotations: number;
  readonly messages: number;
  /** commit items the network may lose for good. */
  readonly drops?: number;
  /** the first thread must move to a new one (HP-6). */
  readonly rekey?: boolean;
  /** a fork here can stay silent until someone talks: send once more before checking. */
  readonly probe?: boolean;
  /** the states a device keeps to return to may expire at any moment. */
  readonly expiry?: boolean;
}

interface Node {
  readonly t: string;
  readonly parent: string | null;
  readonly members: readonly string[];
  readonly epoch: number;
  /** devices whose leaf this commit replaced (R5). */
  readonly again: readonly string[];
  readonly by: string;
}

/** c commit, w welcome, m message, r resync ask. */
export interface Item {
  readonly to: string;
  readonly k: "c" | "w" | "m" | "r";
  readonly n: string;
  readonly f: string;
  readonly m?: number;
}

interface Held {
  at: string;
  /** the node this device joined at: nothing older is held. */
  floor: string;
  removed: boolean;
  /** superseded by a re-key. */
  old: boolean;
  /** the oldest state this device can still return to (kept states expire). */
  kept: string;
}

interface Dev {
  knows: boolean;
  t: Record<string, Held>;
  pend: { n: string; acked: boolean } | null;
  held: Item[];
  /** commits whose welcomes are not out yet. */
  rel: { n: string; to: string[] }[];
  merged: Record<string, string>;
  orphans: Item[];
  dead: string[];
  got: number[];
  /** re-add asks, `thread device`. */
  readd: string[];
  /** threads this device lost or could not join: its bundle keeps asking to be added. */
  lost: string[];
}

interface Msg {
  /** sealed by a sender that knew of the change, in a tree still holding a removed device. */
  exposed?: boolean;
  readonly by: string;
  readonly knew: boolean;
  /** the node it was last sealed in; "" while it waits to be sealed again. */
  n: string;
  /** the members that must be able to read it. */
  to: string[];
  /** the members it was first sealed for: nobody added later may read it (D48). */
  first?: string[];
}

export interface State {
  nodes: Record<string, Node>;
  /** node ids, smallest hash first (only the order among siblings means anything). */
  order: string[];
  dev: Record<string, Dev>;
  net: Item[];
  msgs: Msg[];
  rotations: number;
  messages: number;
  drops: number;
  /** the device of `mayDie` has gone. */
  died: boolean;
  /** how often a device had to forget a thread and ask again (R5): the cost, not a failure. */
  resyncs: number;
}

export interface Step {
  readonly label: string;
  /** a delivery, an ack or a log sync: what a timely network does before any timer. */
  readonly urgent: boolean;
  /** the protocol still has to do this; a state with none left is checked. */
  readonly protocol: boolean;
  readonly run: () => State[];
}

const identity = (device: string) => device[0];
const ask = (thread: string, device: string) => `${thread} ${device}`;
const add = <T>(set: T[], value: T) => { if (!set.includes(value)) set.push(value); };
export const itemKey = (i: Item) => `${i.k}>${i.to}>${i.n}<${i.f}#${i.m ?? ""}`;
const sortItems = (items: Item[]) => items.sort((a, b) => (itemKey(a) < itemKey(b) ? -1 : 1));
const clone = (s: State): State => structuredClone(s);
const joinedThread = (at: string, floor: string, old = false): Held => ({ at, floor, removed: false, old, kept: floor });

export class Model {
  readonly sc: Scenario;
  readonly rules: Rules;
  constructor(sc: Scenario, rules: Rules) {
    this.sc = sc;
    this.rules = rules;
  }

  initial(): State {
    const genesis: Node = { t: "T", parent: null, members: [...this.sc.before].sort(), epoch: 0, again: [], by: this.sc.before[0] };
    const dev: Record<string, Dev> = {};
    for (const d of this.sc.devices) {
      const member = this.sc.before.includes(d);
      dev[d] = {
        knows: !member,
        t: member ? { T: joinedThread("T", "T") } : {},
        pend: null, held: [], rel: [], merged: {}, orphans: [], dead: [], got: [], readd: [], lost: [],
      };
    }
    return {
      nodes: { T: genesis }, order: ["T"], dev, net: [], msgs: [],
      rotations: this.sc.rotations, messages: this.sc.messages, drops: this.sc.drops ?? 0, died: false, resyncs: 0,
    };
  }

  alive(s: State, d: string): boolean { return !this.sc.dead?.includes(d) && !(s.died && this.sc.mayDie === d); }

  private allowed(s: State, d: string): readonly string[] { return s.dev[d].knows ? this.sc.after : this.sc.before; }

  private chain(s: State, n: string): string[] {
    const out: string[] = [];
    for (let at: string | null = n; at !== null; at = s.nodes[at].parent) out.unshift(at);
    return out;
  }

  /** the nodes a device still holds keys for, oldest first. */
  private retained(s: State, h: Held): string[] {
    const chain = this.chain(s, h.at);
    return chain.slice(Math.max(chain.indexOf(h.floor), chain.length - 1 - HORIZON));
  }

  private smaller(s: State, a: string, b: string): boolean { return s.order.indexOf(a) < s.order.indexOf(b); }

  private canReturn(s: State, h: Held, n: string): boolean {
    const chain = this.chain(s, h.at);
    return this.retained(s, h).includes(n) && chain.indexOf(n) >= chain.indexOf(h.kept);
  }

  /** the thread sends go to: the smallest id held (D9). */
  primary(s: State, d: string): string | undefined {
    return Object.entries(s.dev[d].t)
      .filter(([, h]) => !h.removed && !h.old)
      .map(([t]) => t)
      .sort((a, b) => (this.smaller(s, a, b) ? -1 : 1))[0];
  }

  private behind(s: State, d: string): boolean {
    const dev = s.dev[d];
    return dev.orphans.some((o) => {
      const node = s.nodes[o.n];
      const h = dev.t[node.t];
      if (!h || h.removed || o.k === "w") return false;
      // what a sender no longer allowed puts out must never make anyone catch up
      if (this.rules.vouched && !this.allowed(s, d).includes(o.f)) return false;
      // a commit waits for its parent, a message for the state it was sealed in
      const state = o.k === "c" ? node.parent! : o.n;
      if (!this.rules.stateIds) return s.nodes[state].epoch > s.nodes[h.at].epoch;
      return !this.chain(s, h.at).includes(state) && !dev.dead.includes(state);
    });
  }

  private busy(s: State, d: string, t: string): boolean {
    const dev = s.dev[d];
    return (dev.pend !== null && s.nodes[dev.pend.n].t === t) || dev.held.some((i) => s.nodes[i.n].t === t) || this.behind(s, d);
  }

  private put(s: State, item: Item) {
    if (!this.alive(s, item.to) || s.net.some((i) => itemKey(i) === itemKey(item))) return;
    s.net.push(item);
    sortItems(s.net);
  }

  /** the ticket bundle names a thread this device wants back: every other device hears it. */
  private ask(s: State, d: string, t: string, to: readonly string[] = this.sc.devices) {
    for (const x of to) if (x !== d) this.put(s, { to: x, k: "r", n: t, f: d });
  }

  /** a new node, once for every place its hash can fall among its siblings. */
  private grow(s: State, parent: string | null, by: string, members: readonly string[], tag: string, again: readonly string[] = []): { s: State; id: string }[] {
    const base = `${parent ?? ""}/${by}${tag}`;
    let id = base;
    for (let i = 2; s.nodes[id]; i++) id = `${base}#${i}`;
    const node: Node = {
      t: parent === null ? id : s.nodes[parent].t,
      parent,
      members: [...members].sort(),
      epoch: parent === null ? 0 : s.nodes[parent].epoch + 1,
      again,
      by,
    };
    const from = parent === null ? 0 : s.order.indexOf(parent) + 1;
    const gaps = new Set([from, ...s.order.filter((n) => s.nodes[n].parent === parent).map((n) => s.order.indexOf(n) + 1)]);
    return [...gaps].sort((a, b) => a - b).map((at) => {
      const next = clone(s);
      next.nodes[id] = node;
      next.order.splice(at, 0, id);
      return { s: next, id };
    });
  }

  /** stages one commit of `d` on its current node (R4). */
  private commit(s: State, d: string, t: string, members: readonly string[], joiners: readonly string[], tag: string, again: readonly string[] = []): State[] {
    const at = s.dev[d].t[t].at;
    return this.grow(s, at, d, members, tag, again).map(({ s: next, id }) => {
      const dev = next.dev[d];
      const to = next.nodes[at].members.filter((m) => m !== d && !joiners.includes(m));
      for (const m of to) this.put(next, { to: m, k: "c", n: id, f: d });
      if (joiners.length) dev.rel.push({ n: id, to: [...joiners] });
      if (to.length === 0) {
        this.apply(next, d, id);
        this.release(next, d, id);
      } else {
        dev.pend = { n: id, acked: false };
        if (this.rules.welcome === "stage") this.release(next, d, id);
      }
      return next;
    });
  }

  /** a new thread with every allowed device (D8): the creator is alone, so it merges at once. */
  private create(s: State, d: string): State[] {
    const out: State[] = [];
    for (const { s: genesis, id: t } of this.grow(s, null, d, [d], "new")) {
      genesis.dev[d].t[t] = joinedThread(t, t);
      const others = this.allowed(genesis, d).filter((m) => m !== d);
      for (const { s: next, id } of this.grow(genesis, t, d, [d, ...others], "+all")) {
        this.apply(next, d, id);
        next.dev[d].rel.push({ n: id, to: others });
        this.release(next, d, id);
        out.push(next);
      }
    }
    return out;
  }

  private release(s: State, d: string, n: string) {
    const dev = s.dev[d];
    for (const r of dev.rel.filter((r) => r.n === n)) for (const to of r.to) this.put(s, { to, k: "w", n, f: d });
    dev.rel = dev.rel.filter((r) => r.n !== n);
  }

  /** `d` moves its thread to `n`, a child of a node it holds. */
  private apply(s: State, d: string, n: string) {
    const node = s.nodes[n];
    const h = s.dev[d].t[node.t];
    if (node.parent !== null && h.at !== node.parent) this.abandon(s, d, node.t, node.parent);
    h.at = n;
    h.removed = !node.members.includes(d);
    s.dev[d].merged[node.t] = n;
    // the committer forgets an ask once its own commit merges
    if (node.by === d) s.dev[d].readd = s.dev[d].readd.filter((x) => !node.again.some((each) => x === ask(node.t, each)));
  }

  /** drops the states after `keep`: their commits are dead, and what was sealed there goes again. */
  private abandon(s: State, d: string, t: string, keep: string) {
    const dev = s.dev[d];
    const chain = this.chain(s, dev.t[t].at);
    const lost = chain.slice(chain.indexOf(keep) + 1);
    for (const n of lost) {
      add(dev.dead, n);
      // an ask answered by a commit that is now gone is open again
      for (const x of s.nodes[n].again) if (x !== d) add(dev.readd, ask(t, x));
    }
    dev.dead.sort();
    dev.readd.sort();
    if (dev.pend && lost.includes(s.nodes[dev.pend.n].parent!)) dev.pend = null;
    if (this.rules.resend) for (const msg of s.msgs) if (msg.by === d && lost.includes(msg.n)) msg.n = "";
  }

  /** seals again what waits, then retries the orphans until nothing moves. */
  private settle(s: State, d: string) {
    const dev = s.dev[d];
    for (let moved = true; moved;) {
      moved = false;
      for (const item of [...dev.orphans]) {
        if (!dev.orphans.includes(item)) continue;
        dev.orphans = dev.orphans.filter((o) => o !== item);
        this.receive(s, d, item);
        if (!dev.orphans.some((o) => itemKey(o) === itemKey(item))) moved = true;
      }
    }
    const t = this.primary(s, d);
    if (t !== undefined) for (const [m, msg] of s.msgs.entries()) {
      // what went to a thread that lost to a smaller id is sent again on the winner (HP-6)
      const moved = this.rules.resend && msg.n !== "" && s.nodes[msg.n].t !== t;
      if (msg.by === d && (msg.n === "" || moved)) this.seal(s, d, t, m, moved);
    }
  }

  private seal(s: State, d: string, t: string, m: number, moved: boolean) {
    const msg = s.msgs[m];
    const at = s.dev[d].t[t].at;
    const members = s.nodes[at].members;
    const allowed = this.allowed(s, d);
    if (this.rules.holdSend && members.some((x) => !allowed.includes(x))) return void (msg.n = "");
    msg.n = at;
    if (s.dev[d].knows && members.some((x) => !this.sc.after.includes(x))) msg.exposed = true;
    msg.first ??= [...members];
    const first = msg.first;
    const readers = this.rules.lateNone ? members.filter((x) => first.includes(x)) : members;
    msg.to = moved ? [...new Set([...msg.to, ...readers])].sort() : [...readers];
    for (const to of readers) if (to !== d && allowed.includes(to)) this.put(s, { to, k: "m", n: msg.n, f: d, m });
  }

  private orphan(s: State, d: string, item: Item) {
    const dev = s.dev[d];
    if (!dev.orphans.some((o) => itemKey(o) === itemKey(item))) dev.orphans.push(item);
    sortItems(dev.orphans);
  }

  /** whom the item needs this device to know: its sender, and what it brings in or puts out. */
  private refused(s: State, d: string, item: Item): boolean {
    const allowed = this.allowed(s, d);
    const node = s.nodes[item.n];
    if (!allowed.includes(item.f) && !(this.rules.vouched && item.k === "c" && this.vouchedFor(s, d, item.n))) return true;
    if (item.k === "w") return node.members.some((x) => !allowed.includes(x));
    if (item.k !== "c") return false;
    const before = s.nodes[node.parent!].members;
    if (this.rules.justifiedRemoves && before.some((x) => !node.members.includes(x) && allowed.includes(x))) return true;
    return [...node.members.filter((x) => !before.includes(x)), ...node.again].some((x) => !allowed.includes(x));
  }

  /** whether something waiting here, from an allowed sender, was built on or sealed in `n`. */
  private vouchedFor(s: State, d: string, n: string): boolean {
    const allowed = this.allowed(s, d);
    return s.dev[d].orphans.some((o) => {
      if (!allowed.includes(o.f) || (o.k !== "c" && o.k !== "m")) return false;
      return this.chain(s, o.k === "c" ? s.nodes[o.n].parent! : o.n).includes(n);
    });
  }

  private receive(s: State, d: string, item: Item) {
    const dev = s.dev[d];
    const node = s.nodes[item.n];
    if (item.k === "r") {
      const h = dev.t[node.t];
      if (s.dev[item.f].t[node.t]) return;
      if (h && node.t === this.primary(s, d) && s.nodes[h.at].members.includes(item.f)) add(dev.readd, ask(node.t, item.f));
      dev.readd.sort();
      return;
    }
    if (this.refused(s, d, item)) {
      if (this.rules.keepRefused) this.orphan(s, d, item);
      return;
    }
    if (this.rules.implicitAck && !this.rules.hold && dev.pend && item.k !== "w") {
      const state = item.k === "c" ? node.parent! : item.n;
      if (this.chain(s, state).includes(dev.pend.n)) {
        const own = dev.pend.n;
        dev.pend = null;
        this.apply(s, d, own);
        if (this.rules.welcome === "ack") this.release(s, d, own);
      }
    }
    if (this.rules.deepWins && item.k !== "w" && dev.t[node.t]) {
      const proven = item.k === "c" ? node.parent! : item.n;
      if (dev.dead.includes(proven)) this.deepBranch(s, d, dev.t[node.t], proven);
    }
    const h = dev.t[node.t];
    if (item.k === "w") return this.welcomed(s, d, item);
    if (!h) return this.orphan(s, d, item);
    if (item.k === "m") {
      if (this.retained(s, h).includes(item.n)) add(dev.got, item.m!);
      else if (this.chain(s, h.at).includes(item.n)) {
        // the same branch, only too late: the retention limit, not a committer rule
        s.msgs[item.m!].to = s.msgs[item.m!].to.filter((x) => x !== d);
      } else {
        const ahead = node.epoch > s.nodes[h.at].epoch;
        if (ahead || (this.rules.stateIds && !dev.dead.includes(item.n))) this.orphan(s, d, item);
      }
      dev.got.sort();
      return;
    }
    this.commitReceived(s, d, h, item);
  }

  private commitReceived(s: State, d: string, h: Held, item: Item) {
    const dev = s.dev[d];
    const n = item.n;
    const node = s.nodes[n];
    const parent = node.parent!;
    const chain = this.chain(s, h.at);
    if (chain.includes(n) || dev.dead.includes(n)) return;
    if (this.rules.stateIds && dev.dead.includes(parent)) {
      add(dev.dead, n);
      dev.dead.sort();
      return;
    }
    if (!chain.includes(parent)) {
      if (node.epoch - 1 > s.nodes[h.at].epoch || this.rules.stateIds) this.orphan(s, d, item);
      return; // otherwise another branch at an epoch passed: fails as tampered
    }
    if (parent !== h.at) {
      const sibling = chain[chain.indexOf(parent) + 1];
      if (this.smaller(s, n, sibling)) {
        if (this.rules.revert && this.canReturn(s, h, parent)) return this.apply(s, d, n);
        // the kept state expired on a branch others can still leave: only asking again is left
        if (this.rules.revert && chain.length - 1 - chain.indexOf(parent) <= HORIZON) return this.resync(s, d, node.t);
        // R3 as written notices a fork only against the last commit merged, then resyncs
        if (!this.rules.revert && dev.merged[node.t] === sibling) return this.resync(s, d, node.t);
      }
      if (this.rules.revert) add(dev.dead, n);
      dev.dead.sort();
      return;
    }
    if (h.removed) return;
    if (this.rules.hold) {
      if (!dev.held.some((i) => i.n === n)) dev.held.push(item);
      sortItems(dev.held);
      return;
    }
    const own = dev.pend && s.nodes[dev.pend.n].parent === parent ? dev.pend : null;
    if (own && (own.acked || this.rules.ownUnacked) && this.smaller(s, own.n, n)) return void add(dev.dead, n);
    if (own) {
      dev.pend = null;
      dev.rel = dev.rel.filter((r) => r.n !== own.n);
      add(dev.dead, own.n);
    }
    this.apply(s, d, n);
  }

  /**
   * an item built on, or sealed in, a rejected state proves its whole branch was merged by
   * somebody. past the horizon nobody on it can return, so this device moves to it, or (when it
   * cannot, being too far along its own) asks to be added again.
   */
  private deepBranch(s: State, d: string, h: Held, proven: string) {
    const chain = this.chain(s, h.at);
    const branch = this.chain(s, proven);
    const fork = branch.findIndex((x) => !chain.includes(x));
    if (fork < 0 || branch.length - fork <= HORIZON) return;
    if (!this.canReturn(s, h, branch[fork - 1])) return this.resync(s, d, s.nodes[proven].t);
    for (const n of branch.slice(fork)) {
      s.dev[d].dead = s.dev[d].dead.filter((x) => x !== n);
      this.apply(s, d, n);
    }
  }

  private welcomed(s: State, d: string, item: Item) {
    const dev = s.dev[d];
    const n = item.n;
    const t = s.nodes[n].t;
    const h = dev.t[t];
    if (h) {
      const mine = this.chain(s, h.at);
      const theirs = this.chain(s, n);
      const at = mine.findIndex((x, i) => theirs[i] !== undefined && theirs[i] !== x);
      if (at < 0) {
        // same branch: only a welcome ahead of this device can be a new leaf for it
        if (theirs.length <= mine.length || !(this.rules.replaceWelcome || h.removed)) return;
      } else {
        if (!this.rules.replaceWelcome || !this.smaller(s, theirs[at], mine[at])) return;
        this.abandon(s, d, t, mine[at - 1]);
      }
      dev.dead = dev.dead.filter((x) => !theirs.includes(x));
    }
    if (dev.pend && s.nodes[dev.pend.n].t === t) dev.pend = null;
    dev.held = dev.held.filter((i) => s.nodes[i.n].t !== t);
    dev.t[t] = joinedThread(n, n, h?.old);
    dev.lost = dev.lost.filter((x) => x !== t);
    // nothing sealed before this join is owed to this device (the stated cost of R5)
    for (const msg of s.msgs) {
      if (msg.n && s.nodes[msg.n].t === t && !this.chain(s, msg.n).includes(n)) msg.to = msg.to.filter((x) => x !== d);
    }
    // a newer thread with the same friend supersedes the one being re-keyed
    if (this.sc.rekey && t !== "T" && dev.t.T) dev.t.T.old = true;
  }

  /** R5: forget the thread and ask to be added again. */
  private resync(s: State, d: string, t: string) {
    const dev = s.dev[d];
    if (!dev.t[t]) return;
    // what was sealed while this device is without the thread is its stated loss
    for (const msg of s.msgs) {
      if (s.nodes[msg.n]?.t !== t) continue;
      msg.to = msg.to.filter((x) => x !== d);
      if (msg.by === d && this.rules.resend) msg.n = "";
    }
    delete dev.t[t];
    delete dev.merged[t];
    s.resyncs++;
    if (dev.pend && s.nodes[dev.pend.n].t === t) dev.pend = null;
    dev.held = dev.held.filter((i) => s.nodes[i.n].t !== t);
    dev.rel = dev.rel.filter((r) => s.nodes[r.n].t !== t);
    dev.orphans = dev.orphans.filter((o) => s.nodes[o.n].t !== t);
    dev.dead = [];
    add(dev.lost, t);
    dev.lost.sort();
    this.ask(s, d, t);
  }

  /** R1 (HP-5): the membership change `d` may commit now. */
  private change(s: State, d: string) {
    const t = this.primary(s, d);
    const allowed = this.allowed(s, d);
    if (t === undefined || !allowed.includes(d) || this.busy(s, d, t)) return;
    const members = s.nodes[s.dev[d].t[t].at].members;
    const readd = members.filter((x) => x !== d && s.dev[d].readd.includes(ask(t, x)));
    const committers = (id: string) => this.sc.devices.filter((x) =>
      identity(x) === id && allowed.includes(x) && members.includes(x) && !readd.includes(x));
    /** -1: never this device's to commit. the owner identity's devices, then everyone else's. */
    const rankFor = (target: string, isAdd: boolean): number => {
      const owner = identity(target);
      const owners = committers(owner);
      if (identity(d) === owner) return owners.indexOf(d);
      if (isAdd && !this.rules.foreignAdd) return -1;
      const at = this.sc.devices.filter((x) => identity(x) !== owner && committers(identity(x)).includes(x)).indexOf(d);
      return at < 0 ? -1 : owners.length + at;
    };
    const missing = allowed.filter((x) => !members.includes(x) && rankFor(x, true) >= 0);
    const stale = members.filter((x) => !allowed.includes(x) && rankFor(x, false) >= 0);
    const again = readd.filter((x) => allowed.includes(x) && rankFor(x, false) >= 0);
    const ranks = [
      ...missing.map((x) => rankFor(x, true)), ...stale.map((x) => rankFor(x, false)), ...again.map((x) => rankFor(x, false)),
    ];
    if (ranks.length === 0) return;
    return {
      rank: Math.min(...ranks),
      t,
      members: [...members.filter((x) => !stale.includes(x)), ...missing],
      joiners: [...missing, ...again],
      again,
      tag: `${missing.map((x) => "+" + x).join("")}${stale.map((x) => "-" + x).join("")}${again.map((x) => "~" + x).join("")}`,
    };
  }

  steps(s: State): Step[] {
    const out: Step[] = [];
    const one = (label: string, urgent: boolean, f: (next: State) => void, d: string) => out.push({
      label, urgent, protocol: true,
      run: () => {
        const next = clone(s);
        f(next);
        this.settle(next, d);
        return [next];
      },
    });
    for (const [i, item] of s.net.entries()) {
      const what = { c: "commit", w: "welcome", m: "message", r: "resync ask" }[item.k];
      const detail = item.k === "m" ? `#${item.m} from ${item.f} sealed in ${item.n}` : item.n;
      one(`${item.to} receives ${what} ${detail}`, true, (next) => {
        const [taken] = next.net.splice(i, 1);
        this.receive(next, item.to, taken);
      }, item.to);
      if (item.k === "c" && s.drops > 0) out.push({
        label: `the commit ${item.n} to ${item.to} is lost`, urgent: false, protocol: false,
        run: () => {
          const next = clone(s);
          next.net.splice(i, 1);
          next.drops--;
          return [next];
        },
      });
    }
    for (const d of this.sc.devices) if (this.alive(s, d)) this.deviceSteps(s, d, out, one);
    if (this.sc.mayDie && !s.died) out.push({
      label: `${this.sc.mayDie} goes offline for good`, urgent: false, protocol: false,
      run: () => {
        const next = clone(s);
        next.died = true;
        next.net = next.net.filter((i) => i.to !== this.sc.mayDie);
        return [next];
      },
    });
    return out;
  }

  private deviceSteps(s: State, d: string, out: Step[], one: (label: string, urgent: boolean, f: (next: State) => void, d: string) => void) {
    const dev = s.dev[d];
    const app = (label: string, run: () => State[]) => out.push({ label, urgent: false, protocol: false, run });
    const timer = (label: string, run: () => State[]) => out.push({ label, urgent: false, protocol: true, run });
    const then = (states: State[], f?: (next: State) => void) => states.map((next) => {
      f?.(next);
      this.settle(next, d);
      return next;
    });

    if (!dev.knows) one(`${d} learns the device-log change`, true, (n) => { n.dev[d].knows = true; }, d);
    if (dev.pend && !dev.pend.acked) one(`${d}'s commit ${dev.pend.n} is acked`, true, (n) => {
      const pend = n.dev[d].pend!;
      pend.acked = true;
      if (!this.rules.hold) {
        n.dev[d].pend = null;
        this.apply(n, d, pend.n);
      }
      if (this.rules.welcome === "ack") this.release(n, d, pend.n);
    }, d);
    if (this.rules.welcome === "settled") for (const r of dev.rel) {
      if (dev.pend?.n !== r.n) one(`${d} sends the welcome of ${r.n}`, false, (n) => this.release(n, d, r.n), d);
    }
    // the bundle keeps naming a lost thread: a holder that forgot the ask hears it again
    for (const t of dev.lost) {
      const unheard = this.sc.devices.filter((x) => {
        const other = s.dev[x];
        return x !== d && this.alive(s, x) && this.primary(s, x) === t && s.nodes[other.t[t].at].members.includes(d) &&
          this.allowed(s, x).includes(d) && !other.readd.includes(ask(t, d)) && !s.net.some((i) => i.k === "r" && i.to === x && i.f === d);
      });
      if (unheard.length) one(`${d} publishes its bundle again`, false, (n) => this.ask(n, d, t, unheard), d);
    }
    // an item for a thread this device does not hold and cannot join (a refused or lost welcome)
    // waits past the timeout too: the thread goes into the bundle like a lost one
    for (const t of new Set(dev.orphans.filter((o) => o.k !== "r" && (!this.rules.vouched || this.allowed(s, d).includes(o.f))).map((o) => s.nodes[o.n].t))) {
      if (this.rules.askUnjoined && !dev.t[t] && !dev.lost.includes(t)) one(`${d} cannot join ${t} and asks to be added again`, false, (n) => {
        add(n.dev[d].lost, t);
        this.ask(n, d, t);
      }, d);
    }
    if (this.rules.hold && (dev.held.length || dev.pend?.acked)) {
      one(`${d}'s settle window closes`, false, (n) => this.close(n, d), d);
    }
    if (this.behind(s, d)) one(`${d} is behind too long and asks to be re-added (R5)`, false, (n) => {
      for (const t of new Set(n.dev[d].orphans.map((o) => n.nodes[o.n].t))) this.resync(n, d, t);
    }, d);

    const change = this.change(s, d);
    if (change) {
      timer(`${d} (rank ${change.rank}) commits ${change.tag} on ${dev.t[change.t].at}`, () =>
        then(this.commit(s, d, change.t, change.members, change.joiners, change.tag, change.again)));
    }

    const t = this.primary(s, d);
    if (t !== undefined && s.rotations > 0 && !this.busy(s, d, t)) {
      app(`${d} self-updates on ${dev.t[t].at} (R2)`, () =>
        then(this.commit(s, d, t, s.nodes[dev.t[t].at].members, [], ""), (n) => { n.rotations--; }));
    }
    if (this.sc.rekey && t === "T" && !this.busy(s, d, t)) {
      timer(`${d} re-keys to a new thread`, () => then(this.create(s, d), (n) => { n.dev[d].t.T.old = true; }));
    }
    const holdsNone = Object.keys(dev.t).length === 0;
    if (this.sc.expiry && t !== undefined && dev.t[t].kept !== dev.t[t].at) {
      app(`${d} drops the states it could return to`, () => {
        const next = clone(s);
        next.dev[d].t[t].kept = next.dev[d].t[t].at;
        return [next];
      });
    }
    if (s.messages > 0 && this.allowed(s, d).includes(d) && (t !== undefined || holdsNone)) {
      const label = `${d} sends message #${s.msgs.length}${t === undefined ? " (on a new thread)" : ` sealed in ${dev.t[t].at}`}`;
      app(label, () => (t === undefined ? this.create(s, d) : [s]).map((from) => this.send(from, d)));
    }
  }

  send(s: State, d: string): State {
    const next = clone(s);
    next.messages--;
    next.msgs.push({ by: d, knew: next.dev[d].knows, n: "", to: [] });
    this.settle(next, d);
    return next;
  }

  private close(s: State, d: string) {
    const dev = s.dev[d];
    const own = dev.pend?.acked ? dev.pend : null;
    const threads = new Set([...dev.held.map((i) => s.nodes[i.n].t), ...(own ? [s.nodes[own.n].t] : [])]);
    for (const t of threads) {
      const h = dev.t[t];
      const held = dev.held
        .filter((i) => s.nodes[i.n].t === t && s.nodes[i.n].parent === h.at && !this.refused(s, d, i))
        .map((i) => i.n);
      dev.held = dev.held.filter((i) => s.nodes[i.n].t !== t);
      const mine = own && s.nodes[own.n].parent === h.at ? own.n : undefined;
      // as implemented an unacked own commit does not compete; with `ownUnacked` a smaller one
      // rejects the held ones and waits for its ack
      const staged = dev.pend && !dev.pend.acked && s.nodes[dev.pend.n].parent === h.at ? dev.pend.n : undefined;
      const winner = [...held, ...(mine ? [mine] : []), ...(staged && this.rules.ownUnacked ? [staged] : [])]
        .sort((a, b) => (this.smaller(s, a, b) ? -1 : 1))[0];
      if (winner === undefined || winner === staged) continue;
      if (dev.pend && s.nodes[dev.pend.n].parent === h.at) {
        if (winner !== mine) dev.rel = dev.rel.filter((r) => r.n !== dev.pend!.n);
        dev.pend = null;
      }
      this.apply(s, d, winner);
    }
  }

  /** what a state with nothing left to do breaks; undefined when it holds. */
  quiescent(s: State): string | undefined {
    const broken = this.broken(s);
    if (broken === undefined) return;
    const held = this.sc.devices.map((d) => `${d} ${Object.entries(s.dev[d].t).map(([, h]) => h.at + (h.removed ? " (removed)" : "")).join(" & ") || "no thread"}`);
    return `${broken} | ${held.join(", ")}`;
  }

  private broken(s: State): string | undefined {
    const live = this.sc.after.filter((d) => this.alive(s, d));
    const where = (d: string) => {
      const t = this.primary(s, d);
      return t === undefined ? "none" : s.dev[d].t[t].at;
    };
    const holders = live.filter((d) => where(d) !== "none");
    if (holders.length) {
      const nodes = new Set(holders.map(where));
      if (nodes.size > 1) return `fork: ${live.map((d) => `${d} at ${where(d)}`).join(", ")}`;
      const [node] = [...nodes];
      const missing = live.filter((d) => !s.nodes[node].members.includes(d) || where(d) === "none");
      if (missing.length) return `add blocked: ${missing.join(",")} not in the thread at ${node}`;
      const stale = s.nodes[node].members.filter((d) => !this.sc.after.includes(d));
      if (stale.length) return `remove blocked: ${stale.join(",")} still in the thread at ${node}`;
    }
    // with no holder at all, the next send starts a new thread
    for (const [m, msg] of s.msgs.entries()) {
      const leaked = this.sc.devices.filter((d) => msg.knew && !this.sc.after.includes(d) && s.dev[d].got.includes(m));
      if (leaked.length) return `leak: removed ${leaked.join(",")} read message #${m}`;
      const late = this.sc.devices.filter((d) => msg.first && !msg.first.includes(d) && s.dev[d].got.includes(m));
      if (late.length) return `late: ${late.join(",")} read message #${m} sealed before it was added`;
      if (msg.exposed) return `exposed: message #${m} was sealed where a removed device can read it`;
      if (!this.sc.after.includes(msg.by) || !this.alive(s, msg.by)) continue;
      if (msg.n === "" && this.primary(s, msg.by) !== undefined) return `unsent: message #${m} from ${msg.by} never sealed`;
      const lost = live.filter((d) => d !== msg.by && msg.to.includes(d) && !s.dev[d].got.includes(m));
      if (lost.length) return `unread: message #${m} from ${msg.by} never readable by ${lost.join(",")}`;
    }
    return undefined;
  }
}
