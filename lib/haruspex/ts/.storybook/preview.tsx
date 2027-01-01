import addonA11y from "@storybook/addon-a11y";
import addonDocs from "@storybook/addon-docs";
import { definePreview } from "storybook-solidjs-vite";
import { themes } from "storybook/theming";
import "@freqhole/haruspex/theme.css";
import { UiI18nProvider } from "@freqhole/haruspex/solid/ui";
import { Show } from "solid-js";
import { castNames, people, type CastName } from "../stories/_data/cast";
import { CastFrame } from "../stories/_stage/stage";
import { StageSteps } from "../stories/_stage/stage-steps";
import { storyTranslator } from "../stories/_support/pseudo";

const guardedFields = new WeakSet<HTMLInputElement | HTMLTextAreaElement>();
function preserveCaret({ target }: Event) {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) || guardedFields.has(target)) return;
  const value = Object.getOwnPropertyDescriptor(target, "value");
  const setValue = value?.set;
  if (!value?.configurable || !setValue || target.selectionStart === null) return;

  // Storybook's user-event setter moves the caret even on a same-text Solid update.
  // Leave real changes and user-event's boxed values to the original setter.
  Object.defineProperty(target, "value", {
    ...value,
    set(next: unknown) {
      if (typeof next !== "string" || next !== target.value) setValue.call(target, next);
    },
  });
  guardedFields.add(target);
}
document.addEventListener("input", preserveCaret, true);
import.meta.hot?.dispose(() => document.removeEventListener("input", preserveCaret, true));

export default definePreview({
  addons: [addonDocs(), addonA11y()],
  globalTypes: {
    locale: {
      description: "locale",
      toolbar: { title: "locale", items: ["english", "pseudo"], dynamicTitle: true },
    },
    theme: {
      description: "theme",
      toolbar: { title: "theme", items: ["dark", "light"], dynamicTitle: true },
    },
    autoplay: {
      description: "run each story's scripted interactions when it opens (always on in test-storybook)",
      toolbar: {
        title: "autoplay",
        items: [{ value: "off", title: "autoplay: off" }, { value: "on", title: "autoplay: on" }],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: { theme: "dark", locale: "english", autoplay: "off" },
  decorators: [
    (Story, context) => {
      const cast = () => {
        const frame: CastName | "person" | undefined = context.parameters.castFrame;
        return frame === "person" ? castNames.find(name => people[name].id === context.args.person?.id) : frame;
      };
      const compact = context.viewMode === "docs" && context.parameters.haruspex?.compactDocs;
      // edge-to-edge stories fill the canvas, so the frame drops its padding outside docs.
      const edge = context.viewMode !== "docs" && context.parameters.haruspex?.edgeToEdge;
      return <div data-theme={context.globals.theme} style={{ background: compact ? "transparent" : "var(--hx-background)", color: "var(--hx-text)", "min-height": compact ? "0" : "100vh", padding: compact || edge ? "0" : "var(--hx-space-6)" }}>
        <UiI18nProvider translate={storyTranslator(context.globals.locale)}>
          <Show when={context.parameters.haruspex?.scenario && context.loaded?.world?.env}>
            {env => <StageSteps storyId={context.id} scenario={context.parameters.haruspex.scenario} env={env()} />}
          </Show>
          <Show when={cast()} fallback={<Story />}>
            {person => <CastFrame cast={person()}><Story /></CastFrame>}
          </Show>
        </UiI18nProvider>
      </div>;
    },
  ],
  parameters: {
    docs: { theme: themes.dark },
    controls: { expanded: true },
    a11y: { test: "error", options: { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } },
    layout: "fullscreen",
    // our layout widths; 720 is where the panel switches to its wide layout.
    viewport: {
      options: {
        mobile: { name: "small mobile (360px)", styles: { width: "360px", height: "740px" }, type: "mobile" },
        tablet: { name: "tablet (720px)", styles: { width: "720px", height: "1024px" }, type: "tablet" },
        laptop: { name: "laptop (1280px)", styles: { width: "1280px", height: "800px" }, type: "desktop" },
        desktop: { name: "desktop (1920px)", styles: { width: "1920px", height: "1080px" }, type: "desktop" },
      },
    },
    options: { storySort: { order: ["Welcome", "Tour", "what is verified", "Scenarios", "Components", ["primitives", ["Tokens"], "patternz"]] } },
  },
});
