import { expect, waitFor } from "storybook/test";

// resize the preview window, not the panel's container.
export async function withPreviewWidth(width: number, play: (resize: (width: number) => void) => Promise<void>) {
  const frame = window.frameElement;
  if (!frame || !(frame instanceof frame.ownerDocument.defaultView!.HTMLElement))
    throw new Error("resize requires a preview iframe");
  const style = frame.style.cssText;
  const resize = (next: number) => {
    frame.style.setProperty("width", `${next}px`, "important");
    frame.style.setProperty("max-width", "none", "important");
  };
  resize(width);
  try {
    await waitFor(() => expect(window.innerWidth).toBe(width));
    await play(resize);
  } finally {
    frame.style.cssText = style;
  }
}
