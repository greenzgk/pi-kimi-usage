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
});
