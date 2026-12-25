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
import { previewGaps } from "../stories/docs/preview-gaps";

const missing = new Set(previewGaps.map(gap => gap.capability));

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
      const needs = () => context.parameters.haruspex?.needs?.filter((name: string) => missing.has(name)) ?? [];
      const cast = () => {
        const frame: CastName | "person" | undefined = context.parameters.castFrame;
        return frame === "person" ? castNames.find(name => people[name].id === context.args.person?.id) : frame;
      };
      const compact = context.viewMode === "docs" && context.parameters.haruspex?.compactDocs;
      return <div data-theme={context.globals.theme} style={{ background: compact ? "transparent" : "var(--hx-background)", color: "var(--hx-text)", "min-height": compact ? "0" : "100vh", padding: compact ? "0" : "var(--hx-space-6)" }}>
        {(context.parameters.haruspex?.previewOnly || needs().length > 0) && (
          <aside aria-label="capability gaps" style={{ border: "1px solid var(--hx-border)", "border-radius": "var(--hx-radius-sm)", background: "var(--hx-surface)", color: "var(--hx-text-muted)", font: "var(--hx-type-small)/1.5 var(--hx-font)", padding: "var(--hx-space-2) var(--hx-space-3)", "margin-bottom": "var(--hx-space-4)" }}>
            fixture preview only; no live actions.{needs().length > 0 && ` needs: ${needs().join(", ")}`}
          </aside>
        )}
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
    options: { storySort: { order: ["Welcome", "Tour", "what is verified", "Scenarios", "Components", ["primitives", ["Tokens"], "patternz"], "Gaps"] } },
  },
});
