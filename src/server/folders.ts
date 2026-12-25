
import { readdirSync, mkdirSync } from "fs";
import { expandHome, isDir } from "./rpc/args";
import { RpcError } from "../util/rpc-error";
import { isInside } from "../util/files";
import { resolve, join, dirname } from "path";
import { realpath, readdir, stat } from "fs/promises";

/** Browse one level, including empty folders that the recursive mention index doesn't have. */
export async function projectChildren(cwd: string, dir: string): Promise<string[]> {
    try {
        const root = await realpath(cwd);
        const path = await realpath(resolve(root, dir));
        if (!isInside(path, root)) throw new RpcError("Choose a folder in this project.");
        const folders: string[] = [];
        const files: string[] = [];
        for (const entry of await readdir(path, { withFileTypes: true })) {
            let kind: Pick<typeof entry, "isDirectory" | "isFile"> = entry;
            if (entry.isSymbolicLink()) {
                try {
                    const target = await realpath(join(path, entry.name));
                    if (!isInside(target, root)) continue;
                    kind = await stat(target);
                } catch {
                    continue; // A broken link doesn't hide the rest of the folder.
                }
            }
            if (kind.isDirectory()) folders.push(entry.name + "/");
            else if (kind.isFile()) files.push(entry.name);
        }
        // Put ordinary folders before dot folders so .git isn't the default selection.
        const byName = (a: string, b: string) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b);
        const prefix = dir && !dir.endsWith("/") ? dir + "/" : dir;
        return [...folders.sort(byName), ...files.sort(byName)].map((name) => prefix + name);
    } catch (e) {
        if (e instanceof RpcError) throw e;
        throw new RpcError("Couldn’t open this folder.");
    }
}

export function listDirs(path: string): { path: string; parent?: string; dirs: string[] } {
    const p = resolve(expandHome(path || "~"));
    if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
    let dirs: string[] = [];
    try {
        dirs = readdirSync(p, { withFileTypes: true })
            .filter((d) => (d.isDirectory() || (d.isSymbolicLink() && isDir(join(p, d.name)))) && !d.name.startsWith("."))
            .map((d) => d.name)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
            .slice(0, 500);
    } catch {
        // unreadable: no children
    }
    const parent = dirname(p);
    return { path: p, parent: parent !== p ? parent : undefined, dirs };
}

/** A new folder `name` (one name, no path) in the folder `path`: made once, never over something already there. */
export function makeDir(path: string, name: string): { path: string } {
    const parent = resolve(expandHome(path || "~"));
    const n = name.trim();
    if (!n) throw new RpcError("Name the folder.");
    if (n === "." || n === ".." || /[/\\\0]/.test(n)) throw new RpcError("Use a name without slashes.");
    if (!isDir(parent)) throw new RpcError(`${parent} isn't a folder`);
    const dir = join(parent, n);
    try {
        mkdirSync(dir);
    } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        throw new RpcError(code === "EEXIST" ? "Something here already has that name." : code === "EACCES" || code === "EPERM" || code === "EROFS" ? "Can't make a folder here." : (e as Error).message);
    }
    return { path: dir };
}
