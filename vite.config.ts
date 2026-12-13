import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    // Vendored rules for the repo's blank-line conventions; autofix via `vp check --fix`.
    jsPlugins: ["./lint/blank-lines.js"],
    rules: {
      "blank/after-if": "error",
      "blank/before-return": "error",
    },
  },
  staged: {
    // Pre-commit fast path: format and lint (with autofix) the staged files.
    // Type-checking needs the whole project, so it runs in CI instead.
    "*": "vp check --fix",
  },
});
