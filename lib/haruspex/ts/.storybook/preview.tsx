import addonA11y from "@storybook/addon-a11y";
import addonDocs from "@storybook/addon-docs";
import { definePreview } from "storybook-solidjs-vite";
import { themes } from "storybook/theming";
import "@freqhole/haruspex/theme.css";
import { UiI18nProvider } from "@freqhole/haruspex/solid/ui";
import { Show } from "solid-js";
import { castNames, people, type CastName } from "../stories/_data/cast";
import { CastFrame } from "../stories/_stage/stage";
import { storyTranslator } from "../stories/_support/pseudo";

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
  },
  initialGlobals: { theme: "dark", locale: "english" },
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
    options: { storySort: { order: ["Welcome", "Tour", "what is verified", "Scenarios", "Components", ["primitives", ["Tokens"], "patternz"]] } },
  },
});
