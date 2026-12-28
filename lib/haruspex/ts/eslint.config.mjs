import js from "@eslint/js";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import globals from "globals";

const copyAttributes = "aria-label|aria-description|title|placeholder|alt|label|detail|heading|description|text";
const copyAttribute = `JSXAttribute[name.name=/^(${copyAttributes})$/]`;

// existing offenders only: remove entries as schemas move; never add to this baseline.
const schemaBaseline = [
  "src/lychgate/client.ts",
  "src/lychgate/http.ts",
  "src/webauthn/types.ts",
  "src/sync/store.ts",
  "src/devices/link/messages.ts",
  "src/admin/users.ts",
  "src/share/codec.ts",
  "src/devices/messages.ts",
  "src/admin/dispatch.ts",
  "src/devices/wire.ts",
  "src/sync/records.ts",
  "src/admin/knocks.ts",
  "src/sync/messages.ts",
  "src/record/idb.ts",
  "src/record/friend-edge.ts",
  "src/peer/remote.ts",
  "src/peer/notifications-remote.ts",
  "src/peer/chat-remote.ts",
  "src/peer/app-data-remote.ts",
  "src/peer/access-remote.ts",
  "src/peer/backup-remote.ts",
  "src/peer/bootstrap/remote.ts",
  "src/protocol/shared.ts",
  "src/protocol/kinds/test-kind.ts",
  "src/protocol/kinds/test-other.ts",
  "src/social/core/decision.ts",
  "src/peer/core/relay/payload.ts",
  "src/solid/admin/app-directory.ts",
  "src/testing/peer/chat/sealed.ts",
];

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
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["**/schema.ts", "**/codegen/**", "**/*.{test,spec}.{ts,tsx}", "**/{tests,__tests__}/**", ...schemaBaseline],
    plugins: {
      schemas: {
        rules: {
          "object-home": {
            meta: { type: "problem", schema: [], messages: { objectHome: "define z.object in a feature schema.ts" } },
            create(context) {
              return {
                "CallExpression[callee.type='MemberExpression'][callee.object.name='z'][callee.property.name='object']"(node) {
                  context.report({ node, messageId: "objectHome" });
                },
              };
            },
          },
        },
      },
    },
    rules: { "schemas/object-home": "error" },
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
