import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// Type errors are the compiler's job (`npm run typecheck`): this only looks for
// mistakes it cannot see, mostly stale closures in hooks.
export default tseslint.config({
  files: ["src/**/*.{ts,tsx}"],
  extends: [tseslint.configs.base],
  plugins: { "react-hooks": reactHooks },
  linterOptions: { reportUnusedDisableDirectives: "error" },
  rules: {
    "react-hooks/rules-of-hooks": "error",
    "react-hooks/exhaustive-deps": "error",
    eqeqeq: ["error", "always", { null: "ignore" }],
  },
});
