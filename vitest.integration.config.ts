import { defineConfig } from "vitest/config";
import { loadEnv } from "vite";
import path from "path";

export default defineConfig(({ mode }) => {
  // Load environment variables from .env file
  const env = loadEnv(mode, process.cwd(), "");

  return {
    define: {
      __DAINTREE_REMOTE_HOSTS__: "true",
      __DAINTREE_BUILD_COMMIT__: JSON.stringify("test"),
    },
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
        "@shared": path.resolve(import.meta.dirname, "./shared"),
      },
    },
    test: {
      globals: true,
      clearMocks: false,
      environment: "node",
      // Same isolation guards as the unit config (temp DAINTREE_USER_DATA, Canopy
      // scrubbing, process-kill guard), minus its DOM-only priming.
      setupFiles: ["./vitest.integration.setup.ts"],
      // Only include integration tests
      include: ["**/*.integration.test.{js,ts}"],
      exclude: [
        "node_modules",
        "dist",
        "dist-electron",
        "dist-typecheck",
        "build",
        "release",
        "**/.tmp/**",
      ],
      // Higher timeout for API calls (60 seconds per test)
      testTimeout: 60000,
      // Hook timeout for setup/teardown
      hookTimeout: 30000,
      // Run integration tests sequentially to avoid rate limiting
      pool: "forks",
      maxWorkers: 1,
      env: {
        NODE_ENV: "test",
        // Pass through API keys from environment (only if defined)
        ...(env.FIREWORKS_API_KEY && { FIREWORKS_API_KEY: env.FIREWORKS_API_KEY }),
        ...(env.FIREWORKS_AI_KEY && { FIREWORKS_AI_KEY: env.FIREWORKS_AI_KEY }),
        ...(env.OPENAI_API_KEY && { OPENAI_API_KEY: env.OPENAI_API_KEY }),
      },
    },
  };
});
