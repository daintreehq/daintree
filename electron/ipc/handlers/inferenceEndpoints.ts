import { defineIpcNamespace, op } from "../define.js";
import { INFERENCE_ENDPOINTS_METHOD_CHANNELS } from "./inferenceEndpoints.preload.js";
import type {
  CreateInferenceEndpointPayload,
  InferenceEndpointsSnapshot,
  RemoveInferenceEndpointPayload,
  UpdateInferenceEndpointPayload,
} from "../../../shared/types/ipc/inferenceEndpoints.js";

// Inference endpoints (#18446). The service loads on first use, so a host
// nobody added an endpoint on pays only for the handler registration. A key
// goes in with create or update and never comes back out.
const service = () => import("../../services/InferenceEndpointService.js");

export const inferenceEndpointsNamespace = defineIpcNamespace({
  name: "inferenceEndpoints",
  ops: {
    list: op(
      INFERENCE_ENDPOINTS_METHOD_CHANNELS.list,
      async (): Promise<InferenceEndpointsSnapshot> =>
        (await service()).getInferenceEndpointsSnapshot()
    ),
    create: op(
      INFERENCE_ENDPOINTS_METHOD_CHANNELS.create,
      async (payload: CreateInferenceEndpointPayload): Promise<InferenceEndpointsSnapshot> =>
        (await service()).createInferenceEndpoint(payload)
    ),
    update: op(
      INFERENCE_ENDPOINTS_METHOD_CHANNELS.update,
      async (payload: UpdateInferenceEndpointPayload): Promise<InferenceEndpointsSnapshot> =>
        (await service()).updateInferenceEndpoint(payload)
    ),
    remove: op(
      INFERENCE_ENDPOINTS_METHOD_CHANNELS.remove,
      async (payload: RemoveInferenceEndpointPayload): Promise<InferenceEndpointsSnapshot> =>
        (await service()).removeInferenceEndpoint(payload)
    ),
  },
});

export function registerInferenceEndpointsHandlers(): () => void {
  return inferenceEndpointsNamespace.register();
}
