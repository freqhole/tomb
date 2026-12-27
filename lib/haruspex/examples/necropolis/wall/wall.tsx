import { createEffect, createSignal, onMount, Show } from "solid-js";
import { AccentPicker } from "../../../ts/src/solid/ui/profile/accent-picker.jsx";
import { BLACK, BOARD_SIZE, type Board, type InitialImage } from "./board.ts";
import { messages } from "./messages.ts";
import { paintColor } from "./paint-input.ts";
import "./wall.css";

export function Wall(props: {
  board: Board;
  onPaint: (x: number, y: number, color: string) => void;
  onReset?: (image: InitialImage) => void;
}) {
  const [color, setColor] = createSignal(props.board.cells[0].color);
  const [hover, setHover] = createSignal<{ x: number; y: number }>();
  const [cursor, setCursor] = createSignal({ x: 0, y: 0 });
  let canvas!: HTMLCanvasElement;
  let last: { x: number; y: number } | undefined;
  let pointer: number | undefined;
  let pointerColor = BLACK;

  const cellAt = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) * BOARD_SIZE / rect.width);
    const y = Math.floor((event.clientY - rect.top) * BOARD_SIZE / rect.height);
    return x >= 0 && x < BOARD_SIZE && y >= 0 && y < BOARD_SIZE ? { x, y } : undefined;
  };
  const paint = (cell: { x: number; y: number }) => {
    let { x, y } = last ?? cell;
    const dx = Math.abs(cell.x - x);
    const dy = -Math.abs(cell.y - y);
    const sx = x < cell.x ? 1 : -1;
    const sy = y < cell.y ? 1 : -1;
    let error = dx + dy;
    while (true) {
      if (!last || x !== last.x || y !== last.y) props.onPaint(x, y, pointerColor);
      if (x === cell.x && y === cell.y) break;
      const step = 2 * error;
      if (step >= dy) { error += dy; x += sx; }
      if (step <= dx) { error += dx; y += sy; }
    }
    last = cell;
  };
  onMount(() => {
    createEffect(() => {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas context unavailable");
      props.board.cells.forEach((cell, index) => {
        context.fillStyle = cell.color;
        context.fillRect(index % BOARD_SIZE, Math.floor(index / BOARD_SIZE), 1, 1);
      });
    });
  });

  return <section class="necro-wall">
    <div class="necro-wall__controls">
      <AccentPicker value={color()} onChange={value => setColor(value || BLACK)} />
      <Show when={props.onReset}>{reset => <>
        <button type="button" class="hx-button hx-button--secondary" onClick={() => reset()("black")}>{messages.clear}</button>
        <button type="button" class="hx-button hx-button--secondary" onClick={() => reset()("logo")}>{messages.restore}</button>
      </>}</Show>
    </div>
    <div class="necro-wall__grid">
      <canvas ref={element => { canvas = element; }} class="necro-wall__canvas" width={BOARD_SIZE} height={BOARD_SIZE} tabIndex={0}
      role="application" aria-label={messages.board}
      onPointerDown={event => {
        const selected = paintColor(color(), event);
        if (pointer !== undefined || selected === undefined) return;
        const cell = cellAt(event);
        if (!cell) return;
        if (event.button === 2 || event.ctrlKey || event.metaKey) event.preventDefault();
        pointer = event.pointerId;
        pointerColor = selected;
        canvas.setPointerCapture(pointer);
        setHover(cell);
        setCursor(cell);
        paint(cell);
      }}
      onPointerMove={event => {
        const cell = cellAt(event);
        setHover(cell);
        if (pointer !== event.pointerId) return;
        if (cell) { setCursor(cell); paint(cell); } else last = undefined;
      }}
      onPointerLeave={() => setHover(undefined)}
      onContextMenu={event => event.preventDefault()}
      onPointerUp={event => { if (pointer === event.pointerId) { pointer = undefined; last = undefined; } }}
      onPointerCancel={event => { if (pointer === event.pointerId) { pointer = undefined; last = undefined; } }}
      onLostPointerCapture={event => { if (pointer === event.pointerId) { pointer = undefined; last = undefined; } }}
      onFocus={() => setHover(cursor())}
      onBlur={() => setHover(undefined)}
      onKeyDown={event => {
        const { x, y } = cursor();
        const moves: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
        };
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          props.onPaint(x, y, color());
        } else if (moves[event.key]) {
          event.preventDefault();
          const [dx, dy] = moves[event.key];
          const cell = { x: Math.max(0, Math.min(BOARD_SIZE - 1, x + dx)), y: Math.max(0, Math.min(BOARD_SIZE - 1, y + dy)) };
          setCursor(cell);
          setHover(cell);
        }
      }} />
      <Show when={hover()}>{cell => <span aria-hidden="true" class="necro-wall__cell" style={{
        left: `${cell().x * 100 / BOARD_SIZE}%`,
        top: `${cell().y * 100 / BOARD_SIZE}%`,
        width: `${100 / BOARD_SIZE}%`,
        height: `${100 / BOARD_SIZE}%`,
      }} />}</Show>
    </div>
    <output aria-live="polite">{hover()
      ? messages.position(hover()!.x, hover()!.y, props.board.cells[hover()!.y * BOARD_SIZE + hover()!.x].color)
      : ""}</output>
  </section>;
}
