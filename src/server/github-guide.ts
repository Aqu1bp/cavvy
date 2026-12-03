// Placeholder for the review guide (piece 2 of docs/pull-requests.md owns this file and replaces it): until it
// lands, the guide says no guide can be written, so the engine's routing can be built and tested.

import type { MakeGuideRpc } from "../github/guide-contract";
import { RpcError } from "./rpc-error";

export const githubGuideRpc: MakeGuideRpc = () => ({
    guide: async () => ({ status: "none" }),
    write: async () => {
        throw new RpcError("Review guides aren't built yet.", "no_model");
    },
    cancel: async () => null,
});
