import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["dark", "light"].flatMap(theme => [false, true].map(longPlay => ({
      plugins: [solid(), storybookTest({
        initialGlobals: { theme, autoplay: "on" },
        tags: longPlay ? { include: ["long-play"] } : { exclude: ["long-play"] },
      })],
      test: {
        name: longPlay ? `${theme}-long-play` : theme,
        // these two stories took 10.4-11.2s locally and exceeded 15s in CI;
        // welcome seeds three worlds and the tour exercises twelve slides.
        ...(longPlay ? { testTimeout: 30000 } : {}),
        browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: "chromium" }] },
      },
    }))),
  },
});
