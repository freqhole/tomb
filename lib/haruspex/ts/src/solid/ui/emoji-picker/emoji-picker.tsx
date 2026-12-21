import { Picker } from "emoji-picker-element";
import { createRenderEffect, onMount } from "solid-js";
import { joinClasses } from "../join-classes.js";

// the element keeps its styles in a shadow root; this lets the category tabs scroll sideways on
// narrow screens and keeps the emoji list from scrolling the page at its ends.
const SHADOW_STYLE = `
.nav, nav, [role="tablist"] { overflow-x: auto !important; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
.nav::-webkit-scrollbar, nav::-webkit-scrollbar, [role="tablist"]::-webkit-scrollbar { display: none; }
.tabpanel { overscroll-behavior: contain; }
`;

export interface EmojiFullPickerProps {
  onPick(key: string): void;
  class?: string;
}

// emoji data comes from the element's default source (a cdn), as in the prototype.
// fits ChatReactionOverlay's renderFullPicker as is: renderFullPicker={EmojiFullPicker}.
export function EmojiFullPicker(props: EmojiFullPickerProps) {
  const picker = new Picker();
  const style = document.createElement("style");
  style.textContent = SHADOW_STYLE;
  picker.shadowRoot?.appendChild(style);
  picker.addEventListener("emoji-click", event => {
    if (event.detail.unicode) props.onPick(event.detail.unicode);
  });
  onMount(() => {
    const theme = picker.closest("[data-theme]")?.getAttribute("data-theme") === "light" ? "light" : "dark";
    createRenderEffect(() => {
      picker.className = joinClasses("hx-emoji-picker", theme, props.class);
    });
  });
  return picker;
}
