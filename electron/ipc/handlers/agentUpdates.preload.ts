import type { IpcInvokeMap } from "../../types/index.js";

export const AGENT_UPDATES_METHOD_CHANNELS = {
  list: "agent-updates:list",
  check: "agent-updates:check",
  run: "agent-updates:run",
} as const satisfies Record<string, keyof IpcInvokeMap>;

type Methods = typeof AGENT_UPDATES_METHOD_CHANNELS;

export type AgentUpdatesPreloadBindings = {
  [M in keyof Methods]: (
    ...args: IpcInvokeMap[Methods[M]]["args"]
  ) => Promise<IpcInvokeMap[Methods[M]]["result"]>;
};

type Invoker = (channel: string, ...args: unknown[]) => Promise<unknown>;

export function buildAgentUpdatesPreloadBindings(invoke: Invoker): AgentUpdatesPreloadBindings {
  const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of Object.keys(AGENT_UPDATES_METHOD_CHANNELS) as Array<keyof Methods>) {
    const channel = AGENT_UPDATES_METHOD_CHANNELS[method];
    out[method as string] = (...args) => invoke(channel, ...args);
  }
  return out as unknown as AgentUpdatesPreloadBindings;
}
