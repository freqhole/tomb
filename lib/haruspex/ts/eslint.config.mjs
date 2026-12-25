import js from "@eslint/js";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import globals from "globals";

const copyAttributes = "aria-label|aria-description|title|placeholder|alt|label|detail|heading|description|text";
const copyAttribute = `JSXAttribute[name.name=/^(${copyAttributes})$/]`;

export default [
  { ignores: ["coverage/**", "dist/**", "dist-www/**", "node_modules/**", "storybook-static/**", "src/seal/wasm/pkg/**"] },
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
    files: ["src/solid/**/*.{tsx,jsx}"],
    ignores: ["**/*.{test,spec,stories}.{tsx,jsx}", "**/{tests,stories}/**"],
    rules: {
      "no-restricted-syntax": ["error",
        { selector: "JSXText[value=/\\p{L}/u]", message: "move user-visible text to the shared Fluent catalog" },
        { selector: `${copyAttribute} > Literal[value=/[\\s\\S]/]`, message: "translate user-visible attributes with useT()" },
        { selector: `${copyAttribute} > JSXExpressionContainer > :matches(Literal[value=/[\\s\\S]/], TemplateLiteral)`, message: "translate user-visible attributes with useT()" },
      ],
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
