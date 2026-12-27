import { createSignal } from "solid-js";
import { applyPaint, createBoard, resetBoard, type InitialImage } from "./board.ts";
import { messages } from "./messages.ts";
import { Wall } from "./wall.tsx";

export function WallDemo() {
  const [board, setBoard] = createSignal(createBoard("logo"));
  let sequence = 0;
  // integration seam: replace these local callbacks with the authority binding after ACCESS-1-FINISH.
  const onPaint = (x: number, y: number, color: string) =>
    setBoard(current => applyPaint(current, current.generation, { x, y, color, seq: ++sequence }));
  const onReset = (image: InitialImage) => {
    setBoard(current => resetBoard(current, image));
    sequence = 0;
  };
  return <main class="necro-wall-demo">
    <h1 class="necro-wall-demo__heading">{messages.heading}</h1>
    <Wall board={board()} onPaint={onPaint} onReset={onReset} />
  </main>;
}
