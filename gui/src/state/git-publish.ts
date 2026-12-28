// Loaded with the Changes UI. Session calls follow the session's machine.
import { openExternal } from "../lib/platform";
import { handleFor, rpc, toast } from "./app";
import { commitUnavailable, refreshGitChanges } from "./changes";

export const publishActions = {
    rpc, openExternal, toast, refresh: refreshGitChanges,
    blocked: (id: string) => commitUnavailable(handleFor(id))
        ?.replace(/committing/g, "publishing").replace("Git runs the repository's hooks", "Git transports can run configured programs"),
};
