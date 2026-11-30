import { defineConfig } from "vitest/config";
import { availableParallelism } from "os";
import path from "path";
// Same virtual module the renderer build uses for the plugin Tailwind
// compiler's stylesheets. Without it the adapter's contract tests compile
// against empty strings: Vitest stubs every `.css` specifier — `?raw` included
// — so the bytes have to arrive as a virtual JS module instead.
import { pluginStyleContract } from "./scripts/lib/plugin-style-contract.mjs";
import { isRemoteHostSupportedOn } from "./shared/config/remoteHostsSupport.ts";

// Remote Hosts suites assume POSIX paths and Unix sockets by design: the
// boot, both roles' links, and the project service behind host-to-host clone
// and placement. A platform that can't be a Host (Windows, a WSL Shell only,
// see shared/config/remoteHostsSupport.ts) skips them; CI runs them on Linux
// with the platform mocked wherever a Windows Shell's behaviour is tested.
const REMOTE_HOSTS_ONLY_TESTS = isRemoteHostSupportedOn(process.platform, true)
  ? []
  : ["electron/remote/**", "electron/services/projectAcrossHosts/**"];

// The suite asserts en-US number formatting — the plugin kit formats with the
// default locale — so a developer on another locale (en_ZA groups digits with
// spaces) saw kit tests fail that CI never shows. The forked workers inherit
// this, and their ICU reads it when they start.
process.env.LANG = "en_US.UTF-8";
process.env.LC_ALL = "en_US.UTF-8";

// Pure-node shared/ and e2e/ files that use vi.mock, vi.resetModules, or mutate
// process-wide registries/env stay in the isolated pool so state can never leak
// across files.
const SHARED_ISOLATED_TESTS = [
  "shared/utils/__tests__/terminalWakeGate.test.ts",
  "shared/utils/__tests__/ipcErrorSerialization.test.ts",
  "shared/utils/whenClause/__tests__/evaluateWhenClause.test.ts",
  "shared/theme/__tests__/builtInSchemeOutput.test.ts",
  "shared/config/__tests__/agentRegistry.test.ts",
  "e2e/helpers/__tests__/launchTelemetry.test.ts",
];

// Vitest 5 applies CLI `--exclude` only to the root config, not inline
// `projects`. Forward any CLI `--exclude` patterns into every project's exclude
// list so `stabilize.yml`, `release-*.yml`, and `sx test-all` can exclude
// `scenarioLiveness.test.ts` (or any other file) from shards as expected.
const CLI_EXCLUDES: string[] = [];
for (let i = 0; i < process.argv.length; i++) {
  const arg = process.argv[i]!;
  if (arg === "--exclude" && process.argv[i + 1]) {
    CLI_EXCLUDES.push(process.argv[++i]!);
  } else if (arg.startsWith("--exclude=")) {
    CLI_EXCLUDES.push(arg.slice("--exclude=".length));
  }
}

// Renderer files that mutate process-wide state (e.g. process.env.TZ) require
// OS-process isolation (forks) rather than worker_threads.
const RENDERER_FORKS_TESTS = [
  "src/components/Decisions/__tests__/decisionsInvolvementModel.test.ts",
];

// Perf harness unit tests (except scenarioLiveness.test.ts, which stabilize.yml
// and release-*.yml invoke directly in its own job, and scripts/perf/renderer/
// which covers PERF-247/248) and *.bench.test.* micro-benchmarks are opt-in and
// excluded from the default unit suite.
const OPT_IN_PERF_AND_BENCH_EXCLUDES = [
  "scripts/perf/scenarios/**",
  "scripts/perf/lib/**",
  "scripts/perf/__tests__/!(scenarioLiveness.test.ts)",
  "**/*.bench.test.{js,ts,jsx,tsx}",
  "src/components/Tour/__tests__/**",
];

const COMMON_EXCLUDES = [
  "node_modules",
  "dist",
  // Package build output: the CLI's dist/ carries a staged copy of the
  // reference app, tests and preview specs included, that must not run twice.
  "packages/*/dist/**",
  "dist-electron",
  "build",
  "release",
  "**/*.integration.test.{js,ts}",
  // Playwright specs against a plugin's panel preview, run by `playwright test`.
  "plugins/**/review/*.spec.ts",
  ...OPT_IN_PERF_AND_BENCH_EXCLUDES,
  ...REMOTE_HOSTS_ONLY_TESTS,
  ...CLI_EXCLUDES,
];

const SHARED_PLUGINS = [
  pluginStyleContract(),
  // Auto-prime Radix only in jsdom test files that actually import radix-loader,
  // instead of eagerly loading 5 @radix-ui packages in vitest.setup.ts for every
  // jsdom file (hundreds of which never touch Radix).
  {
    name: "vitest-lazy-prime-radix",
    transform(code: string, id: string) {
      if (id.replace(/\\/g, "/").endsWith("/src/components/ui/radix-loader.ts")) {
        return `${code}\nif (typeof document !== "undefined" && !globalThis.__DAINTREE_DEFER_RADIX_IN_TEST__) { await primeRadix(); }\n`;
      }
      return undefined;
    },
  },
];

const SHARED_DEFINE = {
  __DAINTREE_REMOTE_HOSTS__: "true",
  __DAINTREE_REMOTE_HOST_ROLE__: "true",
  __DAINTREE_BUILD_COMMIT__: JSON.stringify("test"),
};

const SHARED_ALIAS = {
  "@": path.resolve(import.meta.dirname, "./src"),
  "@shared": path.resolve(import.meta.dirname, "./shared"),
  // Same source aliases as vite.config.ts; subpaths first so the root entry
  // alias doesn't swallow them.
  "@daintreehq/tour/react": path.resolve(import.meta.dirname, "./packages/tour/src/react.ts"),
  "@daintreehq/tour/kit": path.resolve(import.meta.dirname, "./packages/tour/src/kit.ts"),
  "@daintreehq/tour/mock-app": path.resolve(import.meta.dirname, "./packages/tour/src/mock-app.ts"),
  "@daintreehq/tour": path.resolve(import.meta.dirname, "./packages/tour/src/index.ts"),
  "@daintreehq/plugin-ui": path.resolve(import.meta.dirname, "./src/pluginUi/index.ts"),
  // Source, so a story suite runs against this tree's preview rather than
  // whichever `dist/` the workspace link happens to point at.
  "@daintreehq/plugin-sdk/testing/preview": path.resolve(
    import.meta.dirname,
    "./packages/plugin-sdk/src/testing-preview.ts"
  ),
  // The reference application's tests import the SDK the way a scaffolded
  // project does, by package name; resolve those to source as well.
  "@daintreehq/plugin-sdk/testing": path.resolve(
    import.meta.dirname,
    "./packages/plugin-sdk/src/testing.ts"
  ),
  "@daintreehq/plugin-sdk/operations": path.resolve(
    import.meta.dirname,
    "./packages/plugin-sdk/src/operations.ts"
  ),
};

const SHARED_TEST_OPTIONS = {
  globals: true,
  // Preserve the existing mock lifecycle when upgrading from Vitest 4.
  clearMocks: false,
  environment: "node" as const,
  setupFiles: ["./vitest.setup.ts"],
  onConsoleLog: () => false as const,
  testTimeout: 15000,
  // Paired with testTimeout the way vitest.integration.config.ts pairs its
  // own. Left unset, hooks keep vitest's 10s default, so a `beforeAll` that
  // does strictly more work than any single test in its file gets less time
  // than one: the action suites reset the module graph and re-import every
  // definition cold, which is the heaviest thing in those files. That fits
  // easily in 10s on a warm machine and only misses it under CI contention,
  // which makes it a shard-ordering lottery rather than a real signal.
  hookTimeout: 15000,
  env: {
    NODE_ENV: "development",
  },
};

export default defineConfig({
  plugins: SHARED_PLUGINS,
  define: SHARED_DEFINE,
  resolve: { alias: SHARED_ALIAS },
  test: {
    ...SHARED_TEST_OPTIONS,
    // Cap the upper bound because high-core hosts can otherwise overwhelm
    // Vitest's RPC teardown and turn an all-passing run into an
    // EnvironmentTeardownError. Take the min with the core count so this only
    // ever *lowers* the worker count on big machines.
    maxWorkers: Math.min(availableParallelism(), 8),
    maxConcurrency: 10,
    projects: [
      {
        extends: true,
        test: {
          name: "fast-node",
          // Pure Node suites with zero vi.mock / vi.resetModules / native addons:
          // sharing worker_threads without per-file module isolation cuts CPU
          // overhead by ~3x on these hundreds of tiny files.
          pool: "threads",
          isolate: false,
          include: [
            "shared/**/*.{test,spec}.{js,ts}",
            "electron/schemas/**/*.{test,spec}.{js,ts}",
            "electron/services/migrations/**/*.{test,spec}.{js,ts}",
            "e2e/helpers/__tests__/*.{test,spec}.{js,ts}",
          ],
          exclude: [...COMMON_EXCLUDES, ...SHARED_ISOLATED_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: "renderer",
          // Renderer tests never load @parcel/watcher or other non-context-aware
          // native addons, so worker_threads avoid OS fork overhead while keeping
          // full per-file isolation for vi.mock and Zustand stores.
          pool: "threads",
          isolate: true,
          include: ["src/**/*.{test,spec}.{js,ts,jsx,tsx}"],
          exclude: [...COMMON_EXCLUDES, ...RENDERER_FORKS_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: "main",
          // Forks give each worker its own OS process for @parcel/watcher,
          // better-sqlite3, node-pty, and process.chdir.
          pool: "forks",
          isolate: true,
          include: [
            "electron/**/*.{test,spec}.{js,ts}",
            "scripts/**/*.{test,spec}.{js,ts,mjs,tsx}",
            "plugins/**/*.{test,spec}.{js,ts,jsx,tsx}",
            "packages/**/*.{test,spec}.{js,ts,jsx,tsx}",
            ...SHARED_ISOLATED_TESTS,
            ...RENDERER_FORKS_TESTS,
          ],
          exclude: [
            ...COMMON_EXCLUDES,
            "electron/schemas/**/*.{test,spec}.{js,ts}",
            "electron/services/migrations/**/*.{test,spec}.{js,ts}",
          ],
        },
      },
    ],
  },
});
