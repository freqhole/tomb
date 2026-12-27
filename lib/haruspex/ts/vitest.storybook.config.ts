import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["dark", "light"].map(theme => ({
      plugins: [solid(), storybookTest({ initialGlobals: { theme, autoplay: "on" } })],
      test: {
        name: theme,
        browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: "chromium" }] },
      },
    })),
  },
});
