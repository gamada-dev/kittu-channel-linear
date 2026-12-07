import { defineConfig } from "vitest/config";

// The unit tests run here. The host suites (test/hub-*.test.ts) import Kittu's hub (../../../src, ../../../test): they run in a Kittu checkout, where this repo is installed at
// hub/channels/<kind>/ and Kittu's hub suite runs every test of it.
export default defineConfig({
  test: { environment: "node", include: ["test/**/*.test.ts"], exclude: ["**/node_modules/**", "test/hub-*.test.ts"] },
});
