// Reading the output of a background command in Claude Code's own task folder.

import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, type Stats } from "fs";
import { join } from "path";

/** How much of the end of a command's output file is read for that (bytes): well past it, so redaction sees what it cuts. */
const OUTPUT_READ_BYTES = 64 * 1024;

/**
 * A folder's name under Claude Code's temporary folder, as 2.1.304 makes it: its path, each other character a "-"; past
 * 200 characters, cut there, with "-" and the path's hash (Java's String.hashCode, in base 36). The path in NFC
 * first, as it takes its cwd: a folder named with a decomposed "é" is the composed one's.
 */
export function claudePathSlug(raw: string): string {
    const path = raw.normalize("NFC");
    const slug = path.replace(/[^a-zA-Z0-9]/g, "-");
    if (slug.length <= 200) return slug;
    let h = 0;
    for (let i = 0; i < path.length; i++) h = ((h << 5) - h + path.charCodeAt(i)) | 0;
    return `${slug.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

/**
 * The folder Claude Code writes a session's background commands' output to, worked out as 2.1.304 does (not taken from
 * a path it names): <CLAUDE_CODE_TMPDIR, else /tmp>/claude-<uid>/<the folder's real path, as claudePathSlug>/<session>/
 * tasks. Undefined when it can't be, or its root isn't a folder of the user's own.
 */
export function taskOutputDir(cwd: string, sessionId: string | undefined): string | undefined {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!sessionId || !/^[A-Za-z0-9-]+$/.test(sessionId) || uid === undefined) return undefined;
    try {
        const root = join(realpathSync(process.env.CLAUDE_CODE_TMPDIR || "/tmp"), `claude-${uid}`);
        const st = lstatSync(root);
        if (!st.isDirectory() || st.uid !== uid) return undefined;
        return join(root, claudePathSlug(realpathSync(cwd)), sessionId, "tasks");
    } catch {
        return undefined;
    }
}

/**
 * Where an open file is now, as the system says (not as the path it was opened by says): macOS answers the real path of
 * /dev/fd/N (Bun's realpath asks F_GETPATH), Linux has /proc/self/fd/N. Undefined elsewhere, or when it can't be told.
 */
function openedPath(fd: number): string | undefined {
    try {
        if (process.platform === "darwin") return realpathSync(`/dev/fd/${fd}`);
        if (process.platform === "linux") return readlinkSync(`/proc/self/fd/${fd}`);
    } catch {}
    return undefined;
}

/**
 * The end of a background command's output file, from Claude Code's task-output folder only (#430 review): undefined
 * (the summary stands) unless the file opened is a regular file of the user's with no other name, at that very path
 * (not a symlink, a hard link to another file, or one reached through a folder that's a link: the command can repoint
 * its own output file or folder before it ends, and Claude Code's own reads guard against that). Opened without waiting
 * (O_NONBLOCK), so a FIFO put there can't hold up the event loop. `partial`: its last OUTPUT_READ_BYTES only.
 */
export function outputTail(dir: string, taskId: string): { text: string; partial: boolean } | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) return undefined;
    const path = join(dir, `${taskId}.output`);
    const uid = process.getuid?.();
    const plain = (st: Stats) => st.isFile() && st.nlink === 1 && st.uid === uid;
    let fd: number | undefined;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!plain(st)) return undefined;
        // The file opened is the one at the path (no folder on the way swapped for a link while it was opened).
        const named = lstatSync(path);
        if (!plain(named) || named.dev !== st.dev || named.ino !== st.ino || openedPath(fd) !== path) return undefined;
        const n = Math.min(st.size, OUTPUT_READ_BYTES);
        const buf = Buffer.alloc(n);
        readSync(fd, buf, 0, n, st.size - n);
        return { text: buf.toString("utf8"), partial: n < st.size };
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
