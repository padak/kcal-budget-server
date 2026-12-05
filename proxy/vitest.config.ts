import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Mirrors wrangler's default Text module rule: `import x from "./a.txt"` is the file as a string.
  plugins: [
    {
      name: "text-modules",
      enforce: "pre",
      load(id) {
        return id.endsWith(".txt") ? `export default ${JSON.stringify(readFileSync(id, "utf8"))};` : null;
      },
    },
  ],
  test: { environment: "node", include: ["test/**/*.test.ts", "test/**/*.test.mjs"] },
});
