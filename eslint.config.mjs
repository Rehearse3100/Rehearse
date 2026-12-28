/**
 * eslint.config.mjs
 * ESLint's configuration, in the flat format ESLint 9 reads (it replaces .eslintrc.json).
 * The rule set is Next.js's own, eslint-config-next/core-web-vitals, as it was before the
 * move to Next.js 16. The folders that are linted are named by the lint script in
 * package.json (app, components, lib, hooks), as next.config.mjs named them before.
 *
 * The Next.js 16 rule set brings a newer React Hooks plugin, whose recommended set adds
 * twelve rules as errors. Before the upgrade only rules-of-hooks (error) and
 * exhaustive-deps (warning) existed. The upgrade changes no behaviour, so the twelve are
 * set to warn here and the code they flag is left as it is. Fixing what a rule reports,
 * and putting that rule back to error, is separate work.
 */

import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

/** The React Hooks rules that are new with the upgrade and would be errors by default. */
const NEW_REACT_HOOKS_RULES = [
  "config",
  "error-boundaries",
  "gating",
  "globals",
  "immutability",
  "preserve-manual-memoization",
  "purity",
  "refs",
  "set-state-in-effect",
  "set-state-in-render",
  "static-components",
  "use-memo",
];

const eslintConfig = [
  ...nextCoreWebVitals,
  {
    rules: Object.fromEntries(NEW_REACT_HOOKS_RULES.map((rule) => [`react-hooks/${rule}`, "warn"])),
  },
];

export default eslintConfig;
