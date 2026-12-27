import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Not app code: build output, reports, bundled services with their own tooling, generated files.
    ".next-test/**",
    "coverage/**",
    "public/**",
    "hindsight_service/**",
    "tts_service/**",
    "conductor/**",
  ]),
  {
    rules: {
      // The code base predates this rule and uses `any` widely (ComfyUI workflows, stream events).
      // Reported, not blocking, until those are typed.
      "@typescript-eslint/no-explicit-any": "warn",
      // Existing uses, to be cleaned up one by one rather than in a single risky sweep.
      "@typescript-eslint/ban-ts-comment": "warn",
      "react-hooks/set-state-in-effect": "warn",
      // React Compiler checks that arrived with eslint-config-next 16.5; the existing components
      // (mainly the chat page) predate them.
      "react-hooks/immutability": "warn",
      "react-hooks/static-components": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
    },
  },
]);

export default eslintConfig;
