import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/session-lock.test.ts"],
  },
});
