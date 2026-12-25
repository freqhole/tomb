import { fileURLToPath } from "node:url";
import { defineMain } from "storybook-solidjs-vite";
import { capabilityReport } from "../scripts/capability-gaps.mjs";

export default defineMain({
  core: { disableTelemetry: true, enableCrashReports: false },
  framework: { name: "storybook-solidjs-vite", options: { docgen: false } },
  addons: [
    "@storybook/addon-docs",
    "@storybook/addon-a11y",
    "@storybook/addon-links",
    "@storybook/addon-vitest",
  ],
  stories: ["../stories/**/*.mdx", "../stories/**/*.stories.@(ts|tsx)"],
  viteFinal(config) {
    config.define ??= {};
    config.define.__HARUSPEX_GAPS__ = JSON.stringify(capabilityReport(fileURLToPath(new URL("..", import.meta.url))).gaps);
    config.resolve ??= {};
    const aliases = [
      { find: "@freqhole/haruspex/solid/ui/accounts", replacement: fileURLToPath(new URL("../src/solid/ui/accounts/index.ts", import.meta.url)) },
      { find: "@freqhole/haruspex/solid/ui/emoji-picker", replacement: fileURLToPath(new URL("../src/solid/ui/emoji-picker/index.ts", import.meta.url)) },
      { find: "@freqhole/haruspex/solid/ui", replacement: fileURLToPath(new URL("../src/solid/ui/index.ts", import.meta.url)) },
      { find: "@freqhole/haruspex/theme.css", replacement: fileURLToPath(new URL("../src/solid/ui/theme.css", import.meta.url)) },
      { find: "@freqhole/haruspex/i18n", replacement: fileURLToPath(new URL("../src/i18n/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/solid$/, replacement: fileURLToPath(new URL("../src/solid/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/admin$/, replacement: fileURLToPath(new URL("../src/admin/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/knock$/, replacement: fileURLToPath(new URL("../src/knock/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/identity$/, replacement: fileURLToPath(new URL("../src/identity/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/peer$/, replacement: fileURLToPath(new URL("../src/peer/peer.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/peer\/bootstrap$/, replacement: fileURLToPath(new URL("../src/peer/bootstrap/bootstrap.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/social$/, replacement: fileURLToPath(new URL("../src/social/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/testing$/, replacement: fileURLToPath(new URL("../src/testing/index.ts", import.meta.url)) },
      { find: /^@freqhole\/haruspex\/transport$/, replacement: fileURLToPath(new URL("../src/transport/index.ts", import.meta.url)) },
    ];
    config.resolve.alias = Array.isArray(config.resolve.alias)
      ? [...aliases, ...config.resolve.alias]
      : [...aliases, ...Object.entries(config.resolve.alias ?? {}).map(([find, replacement]) => ({ find, replacement }))];
    return config;
  },
});
