// Before a session, Home can ask its machine for the folder's uncommitted files.
// Only an open row asks for the lines, and only after the list that names it.
import { createMemo, createResource, createSignal } from "solid-js";
import type { GitFileDiff } from "@shared/protocol";
import { app, connOn, homeOn, rpcFor } from "./app";
import { changedOutside } from "./changes";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
let next = 0;

export function projectChanges(visible: () => boolean) {
    const [again, setAgain] = createSignal(0);
    const place = createMemo(() => {
        if (!visible() || app.activeId || !app.homeCwd) return;
        return { cwd: app.homeCwd, on: homeOn(), link: rpcFor(undefined), key: ++next };
    }, undefined, { equals: (a, b) => a?.cwd === b?.cwd && a?.on === b?.on && a?.link === b?.link });
    const request = createMemo(() => {
        const at = place();
        if (at && connOn(at.on) === "open") return { at, outside: changedOutside(), again: again() };
    });
    const [listed] = createResource(request, async (q) => {
        const { at } = q;
        const files = new Map<string, GitFileDiff>();
        const ready = () => request() === q;
        try {
            const g = await at.link.call("git.changes", { cwd: at.cwd });
            // Keep expansion by path through a refresh, never across machines or folders.
            for (const f of g.files) files.set(`${at.key}:${f.pathToken ? "token:" + f.pathToken : "path:" + f.path}`, f);
            return { at, files, ready, repo: g.repo, branch: g.head?.branch, count: g.files.length + g.more, more: g.more, atLeast: Boolean(g.moreAtLeast), added: g.added, removed: g.removed };
        } catch (e) {
            return { at, files, ready, error: message(e), count: 0, more: 0, atLeast: false, added: 0, removed: 0 };
        }
    });
    const changes = createMemo(() => {
        const v = listed();
        if (v?.at === place()) return v;
    });
    return { changes, refresh: () => void setAgain((n) => n + 1) };
}

export type ProjectList = ReturnType<typeof projectChanges>["changes"];
type Lines = { file?: GitFileDiff; error?: string; gone?: boolean; note?: string };

export function projectDiff(list: ProjectList, key: string, open: () => boolean) {
    const row = () => list()?.files.get(key);
    const [lines] = createResource(
        () => {
            if (!open()) return;
            const c = list();
            const f = c?.files.get(key);
            if (c?.ready() && f && !f.pathToken) return { at: c.at, path: f.path };
        },
        async ({ at, path }): Promise<Lines> => {
            try {
                const g = await at.link.call("git.changes", { cwd: at.cwd, path });
                const file = g.files.find((f) => !f.pathToken && f.path === path);
                return file ? { file } : { gone: true };
            } catch (e) {
                return { error: message(e) };
            }
        },
    );
    return (): Lines | undefined => {
        const f = row();
        if (!f) return { gone: true };
        // Home has no session that can resolve a masked path. Never send its label back as a file name.
        if (f.pathToken) return { note: "The file name is hidden." };
        return lines();
    };
}
