import { createSignal, For, onCleanup } from "solid-js";

// small seeded generator, so a message keeps the same picture on every render and in screenshots.
function seeded(text: string) {
  let state = 2166136261;
  for (const char of text) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = Math.imul(state ^ (state >>> 15), 2246822507);
    state = Math.imul(state ^ (state >>> 13), 3266489909);
    return ((state ^= state >>> 16) >>> 0) / 4294967296;
  };
}

type Shape =
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number; width: number; opacity: number }
  | { kind: "circle"; cx: number; cy: number; r: number; opacity: number }
  | { kind: "rect"; x: number; y: number; w: number; h: number; turn: number; opacity: number };

function design(seed: string) {
  const random = seeded(seed);
  const hue = Math.round(random() * 360);
  const shift = 40 + Math.round(random() * 120);
  const angle = Math.round(random() * 360);
  const kind = (["line", "circle", "rect"] as const)[Math.floor(random() * 3)];
  const shapes: Shape[] = Array.from({ length: 4 + Math.floor(random() * 9) }, () => {
    const opacity = 0.15 + random() * 0.4;
    if (kind === "line") return { kind, x1: random() * 160, y1: random() * 96, x2: random() * 160, y2: random() * 96, width: 1 + random() * 6, opacity };
    if (kind === "circle") return { kind, cx: random() * 160, cy: random() * 96, r: 4 + random() * 30, opacity };
    return { kind, x: random() * 140, y: random() * 80, w: 8 + random() * 50, h: 8 + random() * 40, turn: random() * 90, opacity };
  });
  return { hue, shift, angle, shapes };
}

// a stand-in for a picture attachment: a seeded gradient with a random pattern of lines, circles or boxes.
// with `late`, it starts as a thin strip and grows a moment later, like a picture whose size is known only once it loads.
// a picture that already loaded comes back at full size, as a cached image would after scrolling away and back.
const loadedSeeds = new Set<string>();

export function PlaceholderPicture(props: { seed: string; late?: boolean }) {
  const { hue, shift, angle, shapes } = design(props.seed);
  const [loaded, setLoaded] = createSignal(!props.late || loadedSeeds.has(props.seed));
  if (!loaded()) {
    const timer = setTimeout(() => {
      loadedSeeds.add(props.seed);
      setLoaded(true);
    }, 800);
    onCleanup(() => clearTimeout(timer));
  }
  const id = `sb-picture-${props.seed}`;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 160 96"
      preserveAspectRatio="xMidYMid slice"
      style={{
        display: "block",
        "block-size": loaded() ? "6rem" : "0.75rem",
        "inline-size": "10rem",
        "margin-block-start": "var(--hx-space-1)",
        "border-radius": "var(--hx-radius-sm)",
        border: "1px solid var(--hx-border)",
      }}
    >
      <defs>
        <linearGradient id={id} gradientTransform={`rotate(${angle} 0.5 0.5)`}>
          <stop offset="0" stop-color={`hsl(${hue} 70% 55%)`} />
          <stop offset="1" stop-color={`hsl(${(hue + shift) % 360} 65% 35%)`} />
        </linearGradient>
      </defs>
      <rect width="160" height="96" fill={`url(#${id})`} />
      <For each={shapes}>
        {shape => shape.kind === "line"
          ? <line x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} stroke="white" stroke-width={shape.width} stroke-linecap="round" opacity={shape.opacity} />
          : shape.kind === "circle"
            ? <circle cx={shape.cx} cy={shape.cy} r={shape.r} fill="white" opacity={shape.opacity} />
            : <rect x={shape.x} y={shape.y} width={shape.w} height={shape.h} fill="white" opacity={shape.opacity} transform={`rotate(${shape.turn} ${shape.x + shape.w / 2} ${shape.y + shape.h / 2})`} />}
      </For>
    </svg>
  );
}
