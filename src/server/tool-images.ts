// The images a tool call's result brought the model (a screenshot it took, an image file it read), kept by the
// session so its row can show what the model looked at. A CLI's results reach Cavvy once, as they happen, and its
// own session files are its own: so each image is kept here, beside the session's file history, by a hash of it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { imageKey } from "../agent/image-key";
import type { ImagePart } from "../providers/types";

const TYPE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** A kept image's name: a hash of it and its kind. Nothing else is ever read from the folder. */
export const IMAGE_KEY = /^[a-f0-9]{24}\.(png|jpg|gif|webp)$/;

export { imageKey };

/** Where a session's are kept: in its project's folder, as its file history is (session-delete moves both). */
export function toolImagesDir(sessionPath: string, id: string): string {
    return join(dirname(sessionPath), "tool-images", id);
}

/** Keeps each image (once), and gives their keys in order. */
export function keepImages(dir: string, images: readonly ImagePart[]): string[] {
    const keys: string[] = [];
    for (const i of images) {
        const key = imageKey(i);
        if (!key) continue;
        const file = join(dir, key);
        if (!existsSync(file)) {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(file, Buffer.from(i.data, "base64"), { mode: 0o600 });
        }
        keys.push(key);
    }
    return keys;
}

/** A kept image by its key, undefined when it isn't kept (a session from before, or from the terminal). */
export function readKept(dir: string, key: string): { mediaType: string; data: string } | undefined {
    if (!IMAGE_KEY.test(key)) return undefined;
    try {
        return { mediaType: TYPE[key.split(".")[1]!]!, data: readFileSync(join(dir, key)).toString("base64") };
    } catch {
        return undefined;
    }
}

/** The box a thumbnail covers: the GUI's (gui/src/lib/thumbnail-size.ts THUMB_BOX). */
const THUMB_BOX = { width: 240, height: 180 };
/** Under this, an image is sent as it is: a thumbnail wouldn't be much smaller. */
const THUMB_FROM_BYTES = 16 * 1024;
/** Past this many pixels, not decoded here (the providers' own limit, src/providers/images.ts). */
const THUMB_PIXELS = 50_000_000;

/**
 * An image as a row shows it, for a window across a network: scaled to cover THUMB_BOX, as a WebP (a 1600×1280
 * screenshot of 390 KB came to 6.4 KB; a PNG of it, 32 KB). The image itself when it's small already, or can't be
 * decoded here.
 */
export async function thumbOf(i: { mediaType: string; data: string }): Promise<{ mediaType: string; data: string }> {
    if ((i.data.length * 3) / 4 < THUMB_FROM_BYTES) return i;
    try {
        const bytes = Buffer.from(i.data, "base64");
        const { width, height } = await new Bun.Image(bytes, { maxPixels: THUMB_PIXELS }).metadata();
        const scale = Math.max(THUMB_BOX.width / width, THUMB_BOX.height / height);
        if (!(width > 0 && height > 0) || scale >= 1) return i;
        const out = await new Bun.Image(bytes, { maxPixels: THUMB_PIXELS }).resize(Math.max(1, Math.ceil(width * scale)), Math.max(1, Math.ceil(height * scale)), { fit: "fill" }).webp({ quality: 80 }).bytes();
        return { mediaType: "image/webp", data: Buffer.from(out).toString("base64") };
    } catch {
        return i;
    }
}
