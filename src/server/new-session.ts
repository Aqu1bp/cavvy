// What a session is made with (Engine.createSession), and the project one in another checkout is listed under.
import { resolve } from "path";
import { findSessionAnywhere, sessionLabel } from "../agent/session-list";
import { sameRepository } from "../git/session-worktrees";
import { readStore, storeLists } from "./gui-store";
import type { PermissionModeId, SuggestedBy } from "./protocol";
import type { Runtime } from "./runtime";
import { expandHome, isDir, realPath } from "./rpc/args";

export interface NewSession {
    model?: string;
    mode?: PermissionModeId;
    accounts?: Record<string, string>;
    startedBy?: string;
    /** Its folder isn't one of the user's projects (a session that lends to one on a server: guestFor). */
    unlisted?: boolean;
    guestOf?: string;
    /** What its first line keeps: see SessionMeta. */
    from?: string;
    startedOn?: string;
    onBranch?: boolean;
    suggestedBy?: SuggestedBy;
    sorts?: boolean;
}

/** The project a session in `cwd` is listed under: `project`, when it's another folder of the same repository, in any checkout of it. */
export async function projectFor(cwd: string, project: string | undefined): Promise<string | undefined> {
    if (!project) return undefined;
    const at = resolve(expandHome(cwd)), folder = resolve(expandHome(project));
    return isDir(at) && isDir(folder) && realPath(at) !== realPath(folder) && (await sameRepository(at, folder)) ? folder : undefined;
}

/** The project session `id` is listed under (the windows' projectOf), when it works in `cwd`; else `cwd`. `open`: the sessions that are. */
export function projectIn(open: ReadonlyMap<string, Runtime>, id: string, cwd: string): string {
    try {
        const rt = open.get(id);
        const file = rt ? undefined : findSessionAnywhere(id);
        const s = rt ? { cwd: rt.ws.cwd, from: rt.session.meta.from } : file ? sessionLabel(file) : undefined;
        if (s?.cwd && resolve(s.cwd) === resolve(cwd)) return storeLists(readStore()).runs.get(id)?.cwd ?? s.from ?? cwd;
    } catch {
        // its file can't be read: no reason not to start
    }
    return cwd;
}
