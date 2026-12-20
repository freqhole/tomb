import js from "@eslint/js";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import globals from "globals";

export default [
  { ignores: ["coverage/**", "dist/**", "dist-www/**", "node_modules/**", "storybook-static/**"] },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node },
    },
    rules: js.configs.recommended.rules,
  },
  {
    files: ["**/*.{ts,tsx}"],
    plugins: { "@typescript-eslint": tsPlugin },
    rules: {
      "no-undef": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
      }],
    },
  },
  {
    files: ["stories/**/*.{ts,tsx,js,jsx}", ".storybook/**/*.{ts,tsx,js,jsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{ group: ["**/src/**", "src/**"], message: "use a public package subpath" }],
      }],
    },
  },
  {
    files: ["www/sw.template.js"],
    languageOptions: {
      globals: {
        HARUSPEX_CACHE_VALUE: "readonly",
        HARUSPEX_PREFIX_VALUE: "readonly",
        HARUSPEX_URLS_VALUE: "readonly",
        HARUSPEX_BASE_VALUE: "readonly",
        HARUSPEX_INDEX_VALUE: "readonly",
      },
    },
  },
];
