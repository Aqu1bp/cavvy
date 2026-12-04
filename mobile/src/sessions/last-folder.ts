// The folder a new session starts in: the one the last started in on that machine, as long as it's the same Cavvy
// there (a development link, or a server's name, can be pointed at another one and keep its machine id), and as the
// machine names it now. On a Mac, /var, /tmp and /etc are /private's: one folder can come back under both names
// (a session's own worktree is made under the real one), so it's listed once.

import type { HelloResult, ProjectInfo } from "@shared/protocol";

/** As kept: a bare path from before the Cavvy it was on was kept with it. */
export type Remembered = string | { cwd: string; server?: string };

/** Which Cavvy a machine id reaches now: who and where it runs, and its own folder. */
export const serverOf = (hello: Pick<HelloResult, "user" | "host" | "home"> | undefined) => (hello ? `${hello.user}@${hello.host}:${hello.home}` : undefined);

export const cwdOf = (r: Remembered | undefined) => (typeof r === "string" ? r : r?.cwd);

const unprivate = (p: string) => p.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, "");

/** The same folder, whichever of its names each says. */
export const samePath = (a: string, b: string, platform: string | undefined) => a === b || (platform === "darwin" && unprivate(a) === unprivate(b));

/** Each folder once, the first of its names kept. */
export function onceEach<T extends Pick<ProjectInfo, "path">>(list: T[], platform: string | undefined): T[] {
    return list.filter((p, i) => !list.slice(0, i).some((q) => samePath(q.path, p.path, platform)));
}

/**
 * Where to start: the remembered folder as the machine lists it, else the remembered one itself if it was kept on this
 * same Cavvy, else the machine's most recent.
 */
export function settleFolder(remembered: Remembered | undefined, recent: ProjectInfo[], hello: Pick<HelloResult, "user" | "host" | "home" | "platform"> | undefined): string | undefined {
    const cwd = cwdOf(remembered);
    if (cwd) {
        const listed = recent.find((p) => samePath(p.path, cwd, hello?.platform));
        if (listed) return listed.path;
        const server = typeof remembered === "string" ? undefined : remembered?.server;
        if (server && server === serverOf(hello)) return cwd;
    }
    return recent[0]?.path;
}
