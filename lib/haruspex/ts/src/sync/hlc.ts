export type Hlc = readonly [wall: number, counter: number, origin: string];

export const MAX_CLOCK_SKEW_MS = 86_400_000;
export const MAX_WIRE_COUNTER = 0x3fffffff;
const MAX = Number.MAX_SAFE_INTEGER;
const TEXT = /^([0-9]{16}):([0-9]{16}):([!-~]{1,256})$/;

export function encodeHlc([wall, counter, origin]: Hlc): string {
  const text = `${String(wall).padStart(16, "0")}:${String(counter).padStart(16, "0")}:${origin}`;
  if (!parseHlc(text)) throw new RangeError("invalid hybrid logical clock");
  return text;
}

export function parseHlc(text: string): Hlc | undefined {
  const match = TEXT.exec(text);
  if (!match || match[0] !== text) return;
  const wall = Number(match[1]), counter = Number(match[2]);
  if (wall <= MAX && counter <= MAX) return [wall, counter, match[3]];
}

export function tick(local: Hlc, now: number): Hlc {
  return advance(local, now);
}

export function receive(local: Hlc, remote: Hlc, now: number): Hlc {
  return advance(local, now, [Math.min(remote[0], now + MAX_CLOCK_SKEW_MS), remote[1], remote[2]]);
}

function advance(local: Hlc, now: number, remote?: Hlc): Hlc {
  const wall = Math.max(now, local[0], remote?.[0] ?? 0);
  const counter = Math.max(local[0] === wall ? local[1] : -1, remote?.[0] === wall ? remote[1] : -1);
  if (!Number.isSafeInteger(wall) || counter === MAX) throw new RangeError("hybrid logical clock overflow");
  return [wall, counter + 1, local[2]];
}
