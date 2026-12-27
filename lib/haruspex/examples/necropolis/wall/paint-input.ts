import { BLACK } from "./board.ts";

export function paintColor(color: string, event: { button: number; ctrlKey: boolean; metaKey: boolean }): string | undefined {
  if (event.button !== 0 && event.button !== 2) return undefined;
  return event.button === 2 || event.ctrlKey || event.metaKey ? BLACK : color;
}
