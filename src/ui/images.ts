// Turning a terminal paste into files, and reading a clipboard image.
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, join, resolve } from "path";
import { isFile, isImageFile, lexWords, MAX_PROCESS_BYTES, readCapped, resolveExisting, runCommand, wordPath, type ReadGuard, type Runner, type Word } from "../agent/prompt-images";
import { imageMediaType } from "../util/files";
import { sniffImage } from "../util/image-header";

export interface PastePlan {
    /** Image files to attach, in paste order, with the words they came from. */
    files: { path: string; raw: string }[];
    notices: string[];
}

/**
 * What a paste of image paths means. Words that all name image files become
 * attachments; so does one line naming one with its spaces unescaped (copied
 * from a file manager). A lone absolute image path that can't be found gets a
 * notice: a dragged screenshot thumbnail is deleted within seconds. Anything
 * else (prose, code) is undefined and pasted exactly as it came.
 */
export function planPaste(paste: string, cwd: string, guard?: ReadGuard): PastePlan | undefined {
    const body = paste.trim();
    if (!body || body.length > 4000) return undefined;
    // Telling an image from a look-alike reads its first bytes, so only where reading is allowed. A
    // paste naming a refused file is left exactly as it came (spacing and all), with the reason.
    const judge = (paths: string[], raws: string[]): PastePlan | undefined => {
        const refusals = paths.map((p) => guard?.(p));
        if (!paths.every((p, i) => refusals[i] || isImageFile(p))) return undefined;
        if (refusals.some(Boolean)) return { files: [], notices: paths.flatMap((p, i) => (refusals[i] ? [`Can't attach ${basename(p)}: ${refusals[i]}.`] : [])) };
        return { files: paths.map((path, i) => ({ path, raw: raws[i]! })), notices: [] };
    };
    const words = lexWords(body);
    const fileOf = (w: Word | undefined) => {
        const p = wordPath(w);
        return p && imageMediaType(p) ? resolveExisting(resolve(cwd, p)) : undefined;
    };
    const single = words.length === 1 ? words[0]! : undefined;
    // A lone absolute path is unambiguous: what's in it is checked (and reported) when it's read.
    if (single && imageMediaType(wordPath(single)) && /^(\/|~\/|file:\/\/)/i.test(single.value)) {
        const f = fileOf(single);
        const refused = f && guard?.(f);
        if (refused) return { files: [], notices: [`Can't attach ${basename(f)}: ${refused}.`] };
        if (f) return { files: [{ path: f, raw: single.raw }], notices: [] };
        return { files: [], notices: [`Couldn't read ${basename(wordPath(single))} (macOS deletes dragged screenshot thumbnails quickly; save the screenshot to a folder or copy it and paste with Ctrl+V)`] };
    }
    const files = words.map(fileOf);
    if (files.every((f) => f)) {
        const plan = judge(files as string[], words.map((w) => w.raw));
        if (plan) return plan;
    }
    if (!body.includes("\n") && words.length > 1 && /^["']?(\/|~\/|file:\/\/)/i.test(body)) {
        const f = fileOf(lexWords(body, false)[0]);
        if (f) return judge([f], [body]);
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Clipboard

/** osascript writes the clipboard's PNG to the file named by its argument (a hex dump on stdout would be twice the size). */
const CLIPBOARD_SCRIPT = [
    "on run argv",
    "set png to the clipboard as «class PNGf»",
    "set f to open for access (POSIX file (item 1 of argv)) with write permission",
    "try",
    "write png to f",
    "on error e",
    "close access f",
    "error e",
    "end try",
    "close access f",
    "end run",
];

/** The clipboard's image as PNG bytes, or undefined when it holds none (or no tool can read it). */
export async function readClipboardImage(run: Runner = runCommand, platform = process.platform): Promise<Buffer | undefined> {
    const isPng = (b: Buffer | undefined) => (b && b.length && sniffImage(b) === "image/png" ? b : undefined);
    if (platform === "darwin") {
        const dir = mkdtempSync(join(tmpdir(), "cavvy-clip-"));
        try {
            const out = join(dir, "clipboard.png");
            const r = await run(["osascript", ...CLIPBOARD_SCRIPT.flatMap((l) => ["-e", l]), out], 5000);
            return r && r.code === 0 && isFile(out) ? isPng(readCapped(out)) : undefined;
        } catch {
            return undefined;
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
    for (const argv of [["wl-paste", "--type", "image/png"], ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]]) {
        const r = await run(argv, 5000, MAX_PROCESS_BYTES);
        const png = r && r.code === 0 ? isPng(r.stdout) : undefined;
        if (png) return png;
    }
    return undefined;
}
