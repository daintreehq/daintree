/* eslint-disable @typescript-eslint/no-explicit-any -- Playwright evaluate runs outside the typed preload */
import type { ElectronApplication } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { parseTopFootprints } from "./emptyProjectViewMemory";

// Process-tree and per-pid footprint readers shared by the perf harnesses that
// attribute memory to one Daintree process at a time (macOS: `top`'s physical
// footprint, never summed RSS).

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

export function listAppTree(rootPid: number): ProcessRow[] {
  const output = execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  const tree = rows.filter((row) => row.pid === rootPid);
  for (let i = 0; i < tree.length; i++) {
    for (const row of rows) if (row.ppid === tree[i].pid) tree.push(row);
  }
  return tree;
}

export function readFootprints(pids: number[]): Map<number, number> {
  const output = execFileSync(
    "top",
    [
      "-l",
      "1",
      "-n",
      String(pids.length),
      "-F",
      "-R",
      ...pids.flatMap((pid) => ["-pid", String(pid)]),
      "-stats",
      "pid,mem",
    ],
    { encoding: "utf8", timeout: 10_000 }
  );
  return parseTopFootprints(output);
}

export async function viewInventory(app: ElectronApplication) {
  return app.evaluate(() => {
    const pvm = (globalThis as any).__daintreeGetPvm?.();
    return {
      views: (pvm?.getViewInventory?.() ?? []) as Array<{
        projectId: string;
        webContentsId: number;
        state: string;
        pid: number | null;
        guestPids: number[];
      }>,
      activeProjectId: (pvm?.getCacheConfig?.().activeProjectId ?? null) as string | null,
    };
  });
}

/** Runs CDP commands on one view's webContents, attaching only if nobody else has. */
export async function withDebugger(
  app: ElectronApplication,
  webContentsId: number,
  commands: Array<[key: string, method: string, params?: Record<string, unknown>]>
): Promise<Record<string, unknown>> {
  return app.evaluate(
    async ({ webContents }, args) => {
      const wc = webContents.fromId(args.webContentsId);
      if (!wc || wc.isDestroyed()) throw new Error("target view is gone");
      const owned = !wc.debugger.isAttached();
      if (owned) wc.debugger.attach("1.3");
      const results: Record<string, unknown> = {};
      try {
        for (const [key, method, params] of args.commands) {
          try {
            results[key] = await Promise.race([
              wc.debugger.sendCommand(method, params ?? {}),
              new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 15_000)),
            ]);
          } catch (error) {
            results[key] = { error: String(error) };
          }
        }
      } finally {
        if (owned && wc.debugger.isAttached()) wc.debugger.detach();
      }
      return results;
    },
    { webContentsId, commands }
  );
}
