// The file viewer's reads (fs.read): a file inside the session's folders, never past them (a link out included), read
// as a regular file to a bound so a FIFO or a growing log can't hold the server.

import { dirname, join, relative } from "path";
import { createHash, randomUUID } from "crypto";
import { constants } from "fs";
import { access, chmod, lstat, rename, unlink, writeFile } from "fs/promises";
import { imageMediaType, looksBinary, MAX_SHOWN_IMAGE, sniffImage } from "../util/files";
import { confinePath } from "./editors";
import { readRegular } from "./git-changes";
import { RpcError } from "./rpc-error";
import type { FileContent } from "./protocol";

/** The most text the viewer is sent: past it, it offers the editor. */
export const MAX_VIEW_TEXT = 4 * 1024 * 1024;

/** `path` (relative to `cwd`, or absolute) read for the viewer, if it's inside `roots` once links are followed. */
export async function readProjectFile(path: string, cwd: string, roots: string[], editable = false): Promise<FileContent> {
    const t = confinePath(path, cwd, roots);
    if (t.dir) throw new RpcError(`${path} is a folder`, "invalid");
    const rel = relative(cwd, t.path) || t.path;
    const named = { path: t.path, rel };
    // An image by its name is read as one (up to an image's size); judged by its bytes.
    const image = imageMediaType(t.real) !== undefined;
    const r = await readRegular(t.real, image ? MAX_SHOWN_IMAGE : MAX_VIEW_TEXT);
    if (r === null) throw new RpcError(`${path} doesn't exist`, "not_found");
    if (!r) throw new RpcError(`Can't read ${path}`, "invalid");
    if (!r.buf) return { ...named, size: r.size, kind: "large" };
    const mediaType = image ? sniffImage(r.buf) : undefined;
    if (mediaType) return { ...named, size: r.size, kind: "image", mediaType, data: r.buf.toString("base64") };
    if (r.size > MAX_VIEW_TEXT) return { ...named, size: r.size, kind: "large" };
    if (looksBinary(r.buf)) return { ...named, size: r.size, kind: "binary" };
    const text = r.buf.toString("utf8");
    // A lossy UTF-8 decode must never become the next version of the file.
    const version = editable && Buffer.from(text).equals(r.buf) && !text.includes("\0") ? revision(t.real, r.buf) : undefined;
    return { ...named, size: r.size, kind: "text", ...(version && { version }), text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
}

const revision = (path: string, bytes: Buffer) => createHash("sha256").update(path).update("\0").update(bytes).digest("hex");
const saving = new Set<string>();

/** Only an existing text file, and only the version the person saw. Write beside it before replacing it. */
export async function saveProjectFile(path: string, cwd: string, version: string, text: string) {
    const { real, dir } = confinePath(path, cwd, [cwd]);
    if (dir || text.includes("\0") || Buffer.byteLength(text) > MAX_VIEW_TEXT) throw new RpcError("Save a text file up to 4 MB.", "invalid");
    if (saving.has(real)) throw new RpcError("A save is already in progress.", "busy");
    saving.add(real);
    const tmp = join(dirname(real), `.cavvy-${randomUUID()}.tmp`);
    let created = false;
    try {
        const before = await lstat(real);
        if (!before.isFile() || before.nlink !== 1) throw new RpcError("This file can't be edited here.", "invalid");
        await access(real, constants.W_OK);
        const bytes = (await readRegular(real, MAX_VIEW_TEXT))?.buf;
        const conflict = () => new RpcError("File changed on disk. Copy your edits, then cancel to load it.", "conflict");
        if (!bytes || revision(real, bytes) !== version) throw conflict();
        const original = bytes.toString("utf8");
        if (looksBinary(bytes) || !Buffer.from(original).equals(bytes) || original.includes("\0")) throw new RpcError("Not a UTF-8 text file.", "invalid");
        // Textareas normalize line endings and the viewer strips the UTF-8 signature.
        if (original.includes("\r\n") && !/(^|[^\r])\n/.test(original)) text = text.replace(/\r?\n/g, "\r\n");
        if (original.startsWith("\ufeff")) text = "\ufeff" + text;
        if (Buffer.byteLength(text) > MAX_VIEW_TEXT) throw new RpcError("File exceeds 4 MB.", "invalid");
        await writeFile(tmp, text, { flag: "wx", mode: 0o600 });
        created = true;
        await chmod(tmp, before.mode & 0o777);
        const now = await lstat(real);
        if (now.ino !== before.ino || now.ctimeMs !== before.ctimeMs || confinePath(path, cwd, [cwd]).real !== real) throw conflict();
        await rename(tmp, real);
        created = false;
    } catch (e) {
        if (e instanceof RpcError) throw e;
        throw new RpcError("Couldn't save this file. Check folder and file permissions.", "write_failed");
    } finally {
        saving.delete(real);
        if (created) await unlink(tmp).catch(() => {});
    }
}
