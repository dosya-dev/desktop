// Accessibility gate for the renderer: eslint-plugin-jsx-a11y's recommended
// rules and nothing else. This is deliberately not a style or correctness
// lint; run it with `npm run lint:a11y`.
const tsParser = require("@typescript-eslint/parser");
const jsxA11y = require("eslint-plugin-jsx-a11y");

// The source carries `eslint-disable react-hooks/exhaustive-deps` comments
// from editor tooling. ESLint errors on a disable comment for a rule it has
// never heard of, so register the name (never enabled) instead of pulling in
// the real plugin.
const reactHooksStub = {
  rules: { "exhaustive-deps": { meta: { schema: false }, create: () => ({}) } },
};

module.exports = [
  {
    files: ["src/renderer/**/*.tsx"],
    ignores: ["**/*.test.tsx"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: { jsx: true },
      },
    },
    linterOptions: {
      // Other tools' disable comments (react-hooks etc.) are not ours to judge.
      reportUnusedDisableDirectives: "off",
    },
    plugins: { "jsx-a11y": jsxA11y, "react-hooks": reactHooksStub },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      // Every autoFocus in the renderer moves focus into something the user
      // just opened: a dialog's first field, an inline rename box, the code
      // field of a one-step auth screen, the search page's query box. That is
      // the WAI-ARIA dialog pattern, not the page-load focus theft this rule
      // was written for, and in a desktop app there is no page to scroll past.
      "jsx-a11y/no-autofocus": "off",
      // The option rows (HideModal, LockModal) wrap their radio in a label
      // whose text sits a few elements deep, under an icon row and a
      // description. The default depth of 2 cannot see it.
      "jsx-a11y/label-has-associated-control": ["error", { depth: 4 }],
    },
  },
];
