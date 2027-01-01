import { defineMain } from "storybook-solidjs-vite";
import { haruspexSource } from "../scripts/haruspex-source.js";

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
  staticDirs: [{ from: "../www/public", to: "/haruspex-icons" }],
  viteFinal(config) {
    config.resolve ??= {};
    config.resolve.alias = Array.isArray(config.resolve.alias)
      ? [...haruspexSource, ...config.resolve.alias]
      : [...haruspexSource, ...Object.entries(config.resolve.alias ?? {}).map(([find, replacement]) => ({ find, replacement }))];
    return config;
  },
});
