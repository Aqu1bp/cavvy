// The images a reply shows from local files. The model names a file, and often writes the next version over it: read
// from its path each time, every reply that named it showed the latest. So each is kept beside the session as the
// reply is written (with its tool images: tool-images.ts), and the reply says which copy is its own.

import { createHash, randomUUID } from "crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { expandPath, MAX_SHOWN_IMAGE, sniffImage } from "../util/files";
import { readRegular } from "./git-changes";
import { RpcError } from "./rpc-error";
import { imageKey } from "./tool-images";

/**
 * An image file a reply links to, anywhere on this machine (the model can read any file already, and showing one sends
 * nothing out; mockups often live in /tmp). Relative paths are the session's. Judged by its bytes, never an SVG (it can
 * carry script), and read as a regular file to a bound, so a FIFO named like an image can't block the server.
 */
export async function readImageFile(path: string, cwd: string): Promise<{ mediaType: string; bytes: Buffer }> {
    let real: string;
    let dir: boolean;
    try {
        real = realpathSync(expandPath(path, cwd));
        dir = statSync(real).isDirectory();
    } catch {
        throw new RpcError(`${path} doesn't exist`, "not_found");
    }
    if (dir) throw new RpcError(`${path} is a folder`, "invalid");
    const r = await readRegular(real, MAX_SHOWN_IMAGE);
    if (!r) throw new RpcError(`${path} isn't a regular file that can be read`, "not_image");
    if (!r.buf) throw new RpcError(`${path} is too large to show (images up to ${MAX_SHOWN_IMAGE / 1024 / 1024} MB)`, "limit");
    const mediaType = sniffImage(r.buf);
    if (!mediaType) throw new RpcError(`${path} isn't a PNG, JPEG, GIF or WebP image`, "not_image");
    return { mediaType, bytes: r.buf };
}

/** Keeps the image at `path` as it is now: its key in `dir`, or undefined when it can't be read or kept, or needn't be by then (`wanted`). */
export async function keepImageFile(dir: string, path: string, cwd: string, wanted: () => boolean): Promise<string | undefined> {
    let tmp: string | undefined;
    try {
        const { mediaType, bytes } = await readImageFile(path, cwd);
        const key = imageKey({ mediaType, data: bytes.toString("base64") });
        if (!wanted()) return undefined;
        if (!key || existsSync(join(dir, key))) return key;
        // In one go, so the folder isn't made anew once it's been moved away; whole or not at all, or a copy cut short
        // (a full disk) would be taken for the image from then on.
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        tmp = join(dir, `${key}.${randomUUID()}.tmp`);
        writeFileSync(tmp, bytes, { mode: 0o600 });
        renameSync(tmp, join(dir, key));
        return key;
    } catch {
        if (tmp) rmSync(tmp, { force: true });
        return undefined;
    }
}

/** A reply's text, in the GUI's log: that the message at its place is still the one whose images it has. */
export function replyKey(text: string): string {
    return createHash("sha256").update(text).digest("hex").slice(0, 24);
}
