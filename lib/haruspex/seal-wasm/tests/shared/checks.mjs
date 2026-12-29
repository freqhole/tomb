// the checks shared by the node test and the browser page, so one body of code proves both: the
// recorded transcripts replay with identical results, and the three-device scenario runs on every
// suite. nothing here imports node or browser apis; the caller passes the wasm `SealDevice`.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const fromHex = (text) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const pack = (parts) =>
  Uint8Array.from(parts.flatMap((part) => [...new Uint8Array(new Uint32Array([part.length]).buffer).reverse(), ...part]));
export const code = (error) => String(error.message).split(":")[0];

const canonical = (value) =>
  JSON.stringify(value, (_, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner) && !ArrayBuffer.isView(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );

function same(actual, expected, label) {
  if (canonical(actual) !== canonical(expected)) {
    throw new Error(`${label}: expected ${canonical(expected)}, got ${canonical(actual)}`);
  }
}

/** opens an envelope and summarizes the result the way the recorded transcripts do. */
export function attempt(device, bytes, allowed, names, now = 1000) {
  try {
    const opened = device.open(bytes, allowed, now);
    switch (opened.kind) {
      case "message":
        return { ok: "message", content_type: opened.content_type, text: decoder.decode(opened.bytes), sender: names[opened.sender.split("|")[1]] };
      case "commit":
        return { ok: "commit", epoch: opened.epoch };
      case "joined":
        return { ok: "joined", suite: opened.suite };
      default:
        return { ok: "removed" };
    }
  } catch (error) {
    return { error: code(error) };
  }
}

/** restores each receiving device from its recorded state and replays every envelope and mutation. */
export function replayTranscript(SealDevice, transcript) {
  const devices = Object.entries(transcript.devices);
  const allowed = devices.map(([, device]) => `${device.identity}|${device.device}`).join("\n");
  const names = Object.fromEntries(devices.map(([name, device]) => [device.device, name]));
  const restored = Object.fromEntries(
    Object.entries(transcript.initial_state).map(([name, state]) => {
      const device = new SealDevice(fromHex(transcript.devices[name].seed), transcript.devices[name].identity);
      device.import_state(fromHex(state));
      return [name, device];
    }),
  );
  let checks = 0;
  for (const step of transcript.steps) {
    for (const mutation of step.mutations) {
      same(attempt(restored[mutation.device], fromHex(mutation.envelope), allowed, names), { error: mutation.error }, `${step.name}: ${mutation.name}`);
      checks += 1;
    }
    for (const [who, expected] of Object.entries(step.expect)) {
      same(attempt(restored[who], fromHex(step.envelope), allowed, names), expected, `${step.name}: ${who}`);
      checks += 1;
    }
  }
  return checks;
}

/** alice's two devices and bob's: add, send, read, remove one, rotate; returns timing and size rows. */
export function runScenario(SealDevice, suite, now = () => performance.now()) {
  const rows = [];
  const thread = encoder.encode("thread-js");
  const [a1, a2, b1] = [1, 2, 3].map((n, at) => new SealDevice(new Uint8Array(32).fill(n), at < 2 ? "alice" : "bob"));
  const allowed = [a1, a2, b1].map((device) => device.device()).join("\n");
  const names = {};
  for (const [name, device] of Object.entries({ "alice-1": a1, "alice-2": a2, "bob-1": b1 })) names[device.device().split("|")[1]] = name;
  const time = (label, run) => {
    const start = now();
    const value = run();
    rows.push({ suite, label, ms: +(now() - start).toFixed(2) });
    return value;
  };

  a1.create_thread(suite, thread, 1000);
  const tickets = time("tickets", () => [a2.ticket(suite, 1000), b1.ticket(suite, 1000)]);
  const added = time("add two devices", () => a1.add_devices(thread, pack(tickets), allowed, 1000));
  same(added.commit, null, `${suite}: the initial add has no commit`);
  for (const joiner of [a2, b1]) same(attempt(joiner, added.welcome, allowed, names).ok, "joined", `${suite}: join`);

  const sent = time("seal", () => a1.seal(thread, "haruspex:chat", encoder.encode("hello")));
  for (const reader of [a2, b1]) {
    const result = time("open", () => attempt(reader, sent, allowed, names));
    same(result, { ok: "message", content_type: "haruspex:chat", text: "hello", sender: "alice-1" }, `${suite}: read`);
  }

  const removal = time("remove a device", () => a1.remove_device(thread, a2.device()));
  same(attempt(b1, removal, allowed, names).ok, "commit", `${suite}: b1 applies the removal`);
  same(attempt(a2, removal, allowed, names).ok, "removed", `${suite}: a2 learns it is out`);
  const secret = a1.seal(thread, "haruspex:chat", encoder.encode("after the removal"));
  same(attempt(b1, secret, allowed, names).text, "after the removal", `${suite}: b1 reads after the removal`);
  same(attempt(a2, secret, allowed, names), { error: "removed" }, `${suite}: a2 cannot read after the removal`);
  same(attempt(b1, a1.rotate(thread, 2000), allowed, names).ok, "commit", `${suite}: rotation`);

  rows.push({
    suite,
    label: "sizes (bytes)",
    ms: `ticket ${tickets[0].length}, welcome ${added.welcome.length}, commit ${added.commit?.length ?? "null"}, message ${sent.length}`,
  });
  return rows;
}

const fromBase64url = (text) => {
  const plain = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(plain + "=".repeat((4 - (plain.length % 4)) % 4)), (char) => char.charCodeAt(0));
};

/** the kind byte after the version, the suite and the thread of an envelope. */
function envelopeKind(payload) {
  const bytes = fromBase64url(payload);
  const at = 2 + bytes[1];
  return { 1: "welcome", 2: "commit", 3: "application" }[bytes[at + 1 + bytes[at]]] ?? "malformed";
}

/** the comparable part of a manager `call` output, the same as `normal` in rust/src/seal/tests/manager.rs. */
export function normalEffects(output) {
  if (!("put" in output)) return output;
  return {
    state: output.state !== null,
    put: output.put.map(({ payload, ...put }) => ({ ...put, envelope: envelopeKind(payload) })),
    deliver: output.deliver,
    taken: output.taken,
    ask: output.ask.map((ask) =>
      ask.type === "publish"
        ? { ...ask, bundle: { ...ask.bundle, tickets: ask.bundle.tickets.map(({ suite, kind }) => ({ suite, kind })) } }
        : ask,
    ),
    emit: output.emit,
    errors: output.errors.map((error) => error.code),
  };
}

/** replays a recorded manager scenario through `SealManager.call`; returns the number of steps checked. */
export function replayManagerScenario(SealManager, fixture) {
  same(fixture.format, "haruspex-seal-scenario-1", "format");
  const build = (name, state) => new SealManager(JSON.stringify(state ? { ...fixture.devices[name], state } : fixture.devices[name]));
  const managers = Object.fromEntries(Object.keys(fixture.devices).map((name) => [name, build(name)]));
  fixture.steps.forEach((step, at) => {
    const output = JSON.parse(managers[step.device].call(step.method, JSON.stringify(step.input)));
    same(normalEffects(output), step.expect, `${fixture.name} step ${at} (${step.device} ${step.method})`);
    if (step.state) {
      managers[step.device].free();
      managers[step.device] = build(step.device, step.state);
    }
  });
  return fixture.steps.length;
}
