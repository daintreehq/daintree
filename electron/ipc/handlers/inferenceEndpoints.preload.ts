import type { IpcInvokeMap } from "../../types/index.js";

export const INFERENCE_ENDPOINTS_METHOD_CHANNELS = {
  list: "inference-endpoints:list",
  create: "inference-endpoints:create",
  update: "inference-endpoints:update",
  remove: "inference-endpoints:remove",
} as const satisfies Record<string, keyof IpcInvokeMap>;

type Methods = typeof INFERENCE_ENDPOINTS_METHOD_CHANNELS;

export type InferenceEndpointsPreloadBindings = {
  [M in keyof Methods]: (
    ...args: IpcInvokeMap[Methods[M]]["args"]
  ) => Promise<IpcInvokeMap[Methods[M]]["result"]>;
};

type Invoker = (channel: string, ...args: unknown[]) => Promise<unknown>;

export function buildInferenceEndpointsPreloadBindings(
  invoke: Invoker
): InferenceEndpointsPreloadBindings {
  const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of Object.keys(INFERENCE_ENDPOINTS_METHOD_CHANNELS) as Array<keyof Methods>) {
    const channel = INFERENCE_ENDPOINTS_METHOD_CHANNELS[method];
    out[method as string] = (...args) => invoke(channel, ...args);
  }
  return out as unknown as InferenceEndpointsPreloadBindings;
}
