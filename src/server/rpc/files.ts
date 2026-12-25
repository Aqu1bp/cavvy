import type { FilesMethods } from "../protocol";
import { Engine, type EngineClient } from "../engine";
import { projectChildren, listDirs, makeDir } from "../folders";
import { str, isDir, within } from "./args";
import { RpcError } from "../../util/rpc-error";
import { isAbsolute, resolve } from "path";
import { FileIndex } from "../../input/mentions";
import { checkPathInput } from "../editors";
import { isInside } from "../../util/files";
import { readProjectFile, saveProjectFile } from "../file-view";
import type { HandlersFor } from "./handler";

/** A file of the project the window has open, by its path in it. */
function projectFile(engine: Engine, client: EngineClient, p: { readonly cwd?: unknown; readonly sessionId?: unknown; readonly path?: unknown }): { cwd: string; abs: string } {
    const cwd = resolve(str(p.cwd, "cwd"));
    const root = p.sessionId === undefined ? client.homeProject : engine.files.scope(p).cwd;
    if (cwd !== root) throw new RpcError("Reopen this project to access its files.", "not_open");
    const path = str(p.path, "path");
    // Space at its end would be trimmed away (expandPath), naming another file: "a " would open "a".
    if (isAbsolute(path) || path !== path.trimEnd()) throw new RpcError("Invalid project path.", "invalid");
    const abs = resolve(cwd, path);
    if (!isInside(abs, cwd)) throw new RpcError("Choose a file in this project.", "outside");
    return { cwd, abs };
}

export const files = {
    async "fs.mentions"(engine, client, p) {
        const cwd = resolve(str(p.cwd, "cwd"));
        const query = str(p.query ?? "", "query");
        const ws = engine.workspaces.get(cwd);
        // The composer's @ shows a dozen; the Files tab's filter and Go to file ask for more.
        const limit = Math.min(Math.max(Math.floor(Number(p.limit)) || 12, 1), 200);
        if (ws) return await ws.files.searchSoon(query, limit);
        // Home, before a session opens there: the folder's file names (listed, as for a session, nothing read).
        if (!isDir(cwd) || [...engine.removing].some((dir) => within(dir)(cwd))) return [];
        const index = engine.homeFiles.get(cwd) ?? new FileIndex(cwd);
        engine.homeFiles.delete(cwd);
        engine.homeFiles.set(cwd, index);
        for (const [old, dropped] of engine.homeFiles) {
            if (engine.homeFiles.size <= 4) break;
            engine.homeFiles.delete(old);
            dropped.dispose();
        }
        return await index.searchSoon(query, limit);
    },
    async "fs.children"(engine, client, p) {
        return await projectChildren(str(p.cwd, "cwd"), str(p.dir, "dir"));
    },
    async "fs.dirs"(engine, client, p) {
        return listDirs(str(p.path, "path"));
    },
    async "fs.mkdir"(engine, client, p) {
        return makeDir(str(p.path, "path"), str(p.name, "name"));
    },
    async "editors.list"(engine, client, p) {
        return engine.files.editors();
    },
    async "fs.open"(engine, client, p) {
        return engine.files.openInEditor(p, client);
    },
    async "fs.exists"(engine, client, p) {
        return engine.files.exist(p);
    },
    async "fs.image"(engine, client, p) {
        return engine.files.image(p);
    },
    async "fs.files"(engine, client, p) {
        return engine.files.find(p);
    },
    async "fs.search"(engine, client, p) {
        return engine.files.search(client, p);
    },
    async "fs.searchCancel"(engine, client, p) {
        engine.files.stopSearch(client);
        return null;
    },
    async "fs.document"(engine, client, p) {
        const { cwd, abs } = projectFile(engine, client, p);
        const file = await readProjectFile(abs, cwd, [cwd], true);
        // Read again by a viewer that holds it: only said to be the same, not sent.
        return typeof p.have === "string" && "rev" in file && file.rev === p.have ? { kind: "same" } : file;
    },
    async "fs.save"(engine, client, p) {
        const { cwd, abs } = projectFile(engine, client, p);
        await saveProjectFile(abs, cwd, str(p.version, "version"), str(p.text, "text"));
        return null;
    },
    async "fs.read"(engine, client, p) {
        const { cwd, roots } = engine.files.scope(p);
        return readProjectFile(checkPathInput(p.path), cwd, roots);
    },
} satisfies HandlersFor<keyof FilesMethods>;
