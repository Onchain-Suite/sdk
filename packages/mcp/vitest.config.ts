import { defineConfig } from "vitest/config";

export default defineConfig({
  // Each test boots a real MCP client/server pair; give a loaded CI runner room.
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30_000 },
});
