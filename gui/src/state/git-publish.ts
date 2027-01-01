// Loaded with the Changes UI. Session calls follow the session's machine.
import { gitUnavailable } from "@shared/git-availability";
import { openExternal } from "../lib/platform";
import { handleFor, rpc, toast } from "./app";
import { refreshGitChanges } from "./changes";

export const publishActions = {
    rpc, openExternal, toast, refresh: refreshGitChanges,
    blocked: (id: string) => gitUnavailable(handleFor(id)?.view, "publishing"),
};
