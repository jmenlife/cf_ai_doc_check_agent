import { defineConfig } from "vitest/config";

// The tests only cover the rules and the guard, so they skip the Cloudflare plugin.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
