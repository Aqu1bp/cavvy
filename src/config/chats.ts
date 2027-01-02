// Sessions without a project. "No project" is a folder, the chats root (chatsRoot, ~/cavvy-chats): each session started
// there gets a new folder of its own directly in it (server/engine.ts createChat), and is listed under the root.
// docs/starting-sessions.md says what the user sees.

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { NO_PROJECT } from "./no-project";
import { chatsRoot } from "./paths";

export { NO_PROJECT };

/** The path as the disk has it (links followed, its letters as stored); what isn't there, by its parent's. */
function onDisk(p: string): string {
    try {
        return realpathSync.native(p);
    } catch {
        const up = dirname(p);
        return up === p ? p : join(onDisk(up), basename(p));
    }
}

/** `p` is the chats root, however it's spelled or linked to, there or not. Asks the disk: for one folder, not for a list. */
export function isChatsRoot(p: string): boolean {
    const root = chatsRoot();
    return resolve(p) === root || onDisk(resolve(p)) === onDisk(root);
}

/** `p` is directly in the chats root: one session's own folder. Asks the disk, as isChatsRoot. */
export function isChatFolder(p: string): boolean {
    const d = resolve(p);
    return dirname(d) !== d && !isChatsRoot(d) && isChatsRoot(dirname(d));
}

/** The chats root's real path, kept: asked for every session listed. */
let real: { root: string; path: string } | undefined;

/** The chats root, when `p` is it or directly in it by name (no disk asked: for lists). */
function rootOf(p: string): string | undefined {
    const root = chatsRoot();
    if (real?.root !== root) real = { root, path: onDisk(root) };
    const d = resolve(p), up = dirname(d);
    return [root, real.path].some((r) => d === r || up === r) ? root : undefined;
}

/** The folder a session in `cwd`, started `from` another, is listed under: the chats root for one without a project. */
export function listedUnder(cwd: string, from?: string): string {
    return rootOf(from ?? cwd) ?? from ?? cwd;
}

/** As a session's `from` has it: nothing when it's listed under its own folder. */
export function listedFrom(cwd: string, from?: string): { from?: string } {
    const under = listedUnder(cwd, from);
    return under === cwd ? {} : { from: under };
}

/** What a session's project is called. */
export function projectNameOf(cwd: string, from?: string): string {
    const at = from ?? cwd;
    return rootOf(at) ? NO_PROJECT : basename(at) || at;
}

/** The chats root, made when it isn't there (only the user reads it). Throws as mkdir does. */
export function makeChatsRoot(): string {
    const root = chatsRoot();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!statSync(root).isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
    return root;
}

/**
 * A new folder in the chats root, called `name`, else `name-2`, `name-3`…: always made here, never one that was there
 * (mkdir fails on those, so two at once can't get the same). `used`: a session has that path though its folder is gone.
 */
export function makeChatFolder(name: string, used: (path: string) => boolean): string {
    const root = makeChatsRoot();
    for (let i = 1; ; i++) {
        const path = join(root, i === 1 ? name : `${name}-${i}`);
        if (existsSync(path) || used(path)) continue;
        try {
            mkdirSync(path);
            return path;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
    }
}

/** What to call a folder when the message gives no name: chat-2027-01-31, by this machine's clock. */
export function datedChatName(now = new Date()): string {
    const two = (n: number) => String(n).padStart(2, "0");
    return `chat-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** Remove a session's folder in the chats root, only when nothing is in it and no session has it (`used`). True when it went. */
export function removeEmptyChatFolder(path: string, used: (path: string) => boolean): boolean {
    try {
        if (!isChatFolder(path) || !lstatSync(path).isDirectory() || readdirSync(path).length || used(path)) return false;
        // Fails on a folder with something in it, whatever was there a moment ago.
        rmdirSync(path);
        return true;
    } catch {
        return false;
    }
}
