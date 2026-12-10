import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.{ts,tsx}"] },
  resolve: {
    alias: {
      // react-native is a peer and is not installed in this repo.
      "react-native": here("./src/test/react-native.mock.ts"),
      // The core SDK is this repo's root package: test against its source.
      "@onchainsuite/sdk/server": here("../../src/server/index.ts"),
      "@onchainsuite/sdk": here("../../src/index.ts"),
    },
  },
});
