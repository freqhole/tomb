import addonA11y from "@storybook/addon-a11y";
import addonDocs from "@storybook/addon-docs";
import { definePreview } from "storybook-solidjs-vite";
import { themes } from "storybook/theming";
import "@freqhole/haruspex/theme.css";

export default definePreview({
  addons: [addonDocs(), addonA11y()],
  globalTypes: {
    theme: {
      description: "theme",
      toolbar: { title: "theme", items: ["dark", "light"], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: "dark" },
  decorators: [
    (Story, context) => (
      <div data-theme={context.globals.theme} style={{ background: "var(--hx-background)", color: "var(--hx-text)", "min-height": "100vh", padding: "var(--hx-space-6)" }}>
        <Story />
      </div>
    ),
  ],
  parameters: {
    docs: { theme: themes.dark },
    controls: { expanded: true },
    a11y: { test: "todo" },
    layout: "fullscreen",
    options: { storySort: { order: ["Welcome", "Components", "Scenarios", "Gaps"] } },
  },
});
