// The file viewer's reads (fs.read): a file inside the session's folders, never past them (a link out included), read
// as a regular file to a bound so a FIFO or a growing log can't hold the server.

import { dirname, join, relative } from "path";
import { createHash, randomUUID } from "crypto";
import { constants } from "fs";
import { access, chmod, lstat, rename, unlink, writeFile } from "fs/promises";
import { imageMediaType, looksBinary, MAX_SHOWN_IMAGE, sniffImage } from "../util/files";
import { confinePath } from "./editors";
import { readRegular } from "../git/changes";
import { RpcError } from "../util/rpc-error";
import type { FileContent } from "./protocol";

/** The most text the viewer is sent: past it, it offers the editor. */
export const MAX_VIEW_TEXT = 4 * 1024 * 1024;

/**
 * `path` (relative to `cwd`, or absolute) read for the viewer, if it's inside `roots` once links are followed.
 * `editable`: for the Files tab, which may save it (`version`) and reads it again as it changes (`rev`).
 */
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
    if (mediaType) return { ...named, size: r.size, kind: "image", mediaType, data: r.buf.toString("base64"), ...(editable && { rev: revision(t.real, r.buf) }) };
    if (r.size > MAX_VIEW_TEXT) return { ...named, size: r.size, kind: "large" };
    if (looksBinary(r.buf)) return { ...named, size: r.size, kind: "binary" };
    const text = r.buf.toString("utf8");
    const rev = editable ? revision(t.real, r.buf) : undefined;
    const version = rev && roundTrips(text, r.buf) && (await replaceable(t.real)) ? rev : undefined;
    // Whether it can be edited is part of what the viewer holds: a file made writable is sent again.
    return { ...named, size: r.size, kind: "text", ...(version && { version }), ...(rev && { rev: version ? rev : `${rev}-` }), text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
}

const revision = (path: string, bytes: Buffer) => createHash("sha256").update(path).update("\0").update(bytes).digest("hex");

/**
 * Whether an edit box can hold `text` and give the file back as it was but for the edit: UTF-8 that encodes to the
 * same bytes (a lossy decode must never become the next version of the file), and one kind of line ending. A text
 * box keeps only "\n", so "\r\n" is put back on a save only where every line had it; a file that mixes endings, or
 * has a "\r" alone, isn't edited here.
 */
const roundTrips = (text: string, bytes: Buffer) => Buffer.from(text).equals(bytes) && !text.includes("\0") && !/\r(?!\n)/.test(text) && !(text.includes("\r\n") && /(^|[^\r])\n/.test(text));

/**
 * Whether a save can replace it: a regular file with one name (replacing would cut a hard link), that can be written,
 * in a folder that can be (the save writes beside it, then renames).
 */
async function replaceable(real: string): Promise<boolean> {
    try {
        const s = await lstat(real);
        if (!s.isFile() || s.nlink !== 1) return false;
        await access(real, constants.W_OK);
        await access(dirname(real), constants.W_OK);
        return true;
    } catch {
        return false;
    }
}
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
        if (looksBinary(bytes) || !roundTrips(original, bytes)) throw new RpcError("This file can't be edited here.", "invalid");
        // Textareas normalize line endings and the viewer strips the UTF-8 signature.
        if (original.includes("\r\n")) text = text.replace(/\r?\n/g, "\r\n");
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
