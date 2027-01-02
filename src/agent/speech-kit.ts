// The owner selects a LocalSpeech folder, never a program. The desktop and
// a paired phone must both get the same verified, network-isolated runner.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// SHA-256 of Evidence/Support.json. It covers the executable, model weights,
// libraries and Python modules. The folder's own checksums alone cannot grant trust.
export const SPEECH_INDEX = "d561a3d4becfcdc9312eb3d31541b44ec985c59594f47c5fbe9afcfd5981cc9a";
const changed = () => new Error("Choose an intact LocalSpeech folder for this version of Cavvy.");
type Manifest = Record<string, [number, string]>;

async function manifest(folder: string, digest: string): Promise<Manifest> {
    const evidence = join(folder, "Evidence");
    if (!(await lstat(evidence)).isDirectory()) throw changed();
    const name = join(evidence, "Support.json");
    const stat = await lstat(name);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw changed();
    const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const data = await file.readFile();
        if (createHash("sha256").update(data).digest("hex") !== digest) throw changed();
        return JSON.parse(data.toString("utf8")) as Manifest;
    } finally {
        await file.close();
    }
}

async function contents(root: string, expected: Manifest, signal: AbortSignal) {
    const names: string[] = [];
    const folders = new Set<string>();
    for (const path of Object.keys(expected)) {
        for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) folders.add(path.slice(0, i));
    }
    async function visit(prefix: string) {
        signal.throwIfAborted();
        const entries = await readdir(join(root, prefix), { withFileTypes: true });
        for (const entry of entries) {
            const path = prefix + entry.name;
            if (entry.isDirectory() && folders.has(path)) await visit(path + "/");
            else if (entry.isFile() && Object.hasOwn(expected, path)) names.push(path);
            else if (entry.name !== ".DS_Store" || !entry.isFile()) throw changed();
        }
    }
    if (!(await lstat(root)).isDirectory()) throw changed();
    await visit("");
    if (!Object.hasOwn(expected, "transcribe") || names.length !== Object.keys(expected).length) throw changed();
    return names;
}

export class SpeechKit {
    // In-memory only. A move, replacement or in-place edit invalidates the
    // corresponding entry. Recheck directory membership on every use.
    private stamps = new Map<string, string>();

    constructor(private readonly digest = SPEECH_INDEX) {}

    /** Cheap setup check for the dialog only. A match never authorizes a run. */
    async matches(folder: unknown) {
        if (typeof folder !== "string" || !isAbsolute(folder)) return false;
        try {
            await manifest(folder, this.digest);
            return (await lstat(join(folder, "Support", "transcribe"))).isFile();
        } catch {
            return false;
        }
    }

    async verify(folder: string, signal: AbortSignal) {
        signal.throwIfAborted();
        const local = await realpath(folder);
        const root = join(local, "Support");
        const expected = await manifest(local, this.digest);
        const todo = await contents(root, expected, signal);
        const fresh = new Map<string, string>();
        const cached = this.stamps;
        const check = async () => {
            const buffer = Buffer.allocUnsafe(1024 * 1024);
            while (todo.length) {
                signal.throwIfAborted();
                const name = todo.pop()!;
                const path = join(root, name);
                const [size, sha] = expected[name]!;
                const stat = await lstat(path, { bigint: true });
                if (!stat.isFile() || Number(stat.size) !== size) throw changed();
                const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("-");
                if (cached.get(path) !== stamp) {
                    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
                    try {
                        const hash = createHash("sha256");
                        let length = 0;
                        while (length < size) {
                            signal.throwIfAborted();
                            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - length));
                            if (!bytesRead) throw changed();
                            length += bytesRead;
                            hash.update(buffer.subarray(0, bytesRead));
                        }
                        if (hash.digest("hex") !== sha) throw changed();
                    } finally {
                        await file.close();
                    }
                }
                fresh.set(path, stamp);
            }
        };
        try {
            await Promise.all([check(), check(), check()]);
        } finally {
            todo.length = 0;
        }
        signal.throwIfAborted();
        this.stamps = fresh;
        return { folder: local, executable: join(root, "transcribe") };
    }
}
