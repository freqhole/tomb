import { Picker } from "emoji-picker-element";
import { createRenderEffect, onMount } from "solid-js";
import { useT } from "../i18n/context.jsx";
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
  const t = useT();
  const picker = new Picker();
  const copy = () => ({
    categoriesLabel: t("emoji-picker-categories"),
    emojiUnsupportedMessage: t("emoji-picker-unsupported"),
    favoritesLabel: t("emoji-picker-favorites"),
    loadingMessage: t("emoji-picker-loading"),
    networkErrorMessage: t("emoji-picker-network-error"),
    regionLabel: t("emoji-picker-region"),
    searchLabel: t("emoji-picker-search"),
    searchDescription: t("emoji-picker-search-description"),
    searchResultsLabel: t("emoji-picker-search-results"),
    skinToneDescription: t("emoji-picker-skin-tone-description"),
    // the picker replaces this token with the selected tone after rendering.
    skinToneLabel: t("emoji-picker-skin-tone", { skinTone: "{skinTone}" }),
    skinTonesLabel: t("emoji-picker-skin-tones"),
    skinTones: (["default", "light", "medium-light", "medium", "medium-dark", "dark"] as const)
      .map(tone => t(`emoji-picker-tone-${tone}`)),
    categories: {
      custom: t("emoji-picker-category-custom"),
      "smileys-emotion": t("emoji-picker-category-smileys-emotion"),
      "people-body": t("emoji-picker-category-people-body"),
      "animals-nature": t("emoji-picker-category-animals-nature"),
      "food-drink": t("emoji-picker-category-food-drink"),
      "travel-places": t("emoji-picker-category-travel-places"),
      activities: t("emoji-picker-category-activities"),
      objects: t("emoji-picker-category-objects"),
      symbols: t("emoji-picker-category-symbols"),
      flags: t("emoji-picker-category-flags"),
    },
  });
  createRenderEffect(() => { picker.i18n = copy(); });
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
