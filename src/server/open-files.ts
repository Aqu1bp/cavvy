// The files of what's open (a session's folders, a project a window has open): opened in the user's editor, linked to
// from a reply, found by name and searched. A path from a window is confined to those folders.

import { childEnv } from "../util/env";
import { searchProject } from "./project-search";
import { readRegular } from "../git/changes";
import { redactedError } from "../git/handles";
import { existsSync, realpathSync, statSync } from "fs";
import { sessionWorktree } from "../git/session-worktrees";
import type { Params } from "./rpc/handler";
import { expandPath, MAX_SHOWN_IMAGE, sniffImage } from "../util/files";
import { RpcError } from "../util/rpc-error";
import { str, optStr, isInt } from "./rpc/args";
import { resolve, isAbsolute, basename } from "path";
import { EDITORS, detectEditor, takesLines, editorById, position, MAX_LINE, MAX_COL, confinePath, editorArgv, checkPathInput, opensAsProject, opensInside } from "./editors";
import type { EditorInfo, ProjectSearchResult } from "./protocol";
import type { DetectEnv } from "./editors";
import { Runtime } from "./runtime";
import { type EngineClient } from "./engine";
import { Workspace } from "./workspace";

export interface OpenFilesHost {
    readonly workspaces: ReadonlyMap<string, Workspace>;
    runtime(id: unknown): Runtime;
    /** The editor chosen in Settings. */
    editor(): string | undefined;
    editorEnv(): DetectEnv;
    launchEditor(argv: string[]): Promise<void>;
    /** It's on a server: no screen to open an editor on. */
    isAway(): boolean;
}

export class OpenFiles {
    /** Each window's search in progress: a new one stops it. */
    private readonly searches = new Map<EngineClient, AbortController>();

    constructor(private readonly o: OpenFilesHost) {}

    /** The window left its search, or is gone. */
    stopSearch(client: EngineClient) {
        this.searches.get(client)?.abort();
        this.searches.delete(client);
    }

    editors(): { editors: EditorInfo[]; selected?: string } {
        const env = this.o.editorEnv();
        const editors = EDITORS.filter((d) => d.style !== "reveal" || env.platform === "darwin").map((d) => {
            const f = detectEditor(d, env);
            return { id: d.id, name: d.name, installed: Boolean(f), lines: Boolean(f && takesLines(f)) };
        });
        return { editors, selected: this.o.editor() };
    }

    /**
     * The folder a path from the GUI is resolved against, and the roots it
     * must stay inside: a session's cwd plus its additionalDirectories, or a
     * project that's open in Cavvy. Any other folder is refused, so the GUI
     * can't widen the roots by naming one.
     */
    scope(p: { readonly sessionId?: unknown; readonly cwd?: unknown }): { cwd: string; roots: string[] } {
        if (p.sessionId !== undefined) {
            const rt = this.o.runtime(p.sessionId);
            return { cwd: rt.ws.cwd, roots: rt.checker.workspaceRoots() };
        }
        const ws = this.o.workspaces.get(resolve(str(p.cwd, "cwd")));
        if (!ws) throw new RpcError("That folder isn't open in Cavvy", "not_open");
        const extra = ws.settings.permissions?.additionalDirectories ?? [];
        return { cwd: ws.cwd, roots: [ws.cwd, ...extra.map((d) => expandPath(d, ws.cwd))] };
    }

    async openInEditor(p: Params<"fs.open">, client?: EngineClient): Promise<{ editor: string }> {
        // A server has no screen to open one on, and the editor chosen in Settings is the user's own computer's.
        if (this.o.isAway()) throw new RpcError("Editors can't open a server's files yet.", "unsupported");
        const id = optStr(p.editor) ?? this.o.editor();
        if (!id) throw new RpcError("Choose an editor in Settings → General → Open files with.", "no_editor");
        const def = editorById(id);
        if (!def) throw new RpcError("Unknown editor", "invalid");
        const env = this.o.editorEnv();
        if (env.platform === "win32") throw new RpcError("Opening files in an editor isn't supported on Windows yet.", "unsupported");
        const found = detectEditor(def, env);
        if (!found) throw new RpcError(`${def.name} isn't installed on this computer. Choose another editor in Settings → General.`, "not_installed");
        const line = position(p.line, "line", MAX_LINE);
        const col = position(p.col, "col", MAX_COL);
        const folder = p.folder === true;
        // Before a session, the Files tab's project (fs.document's scope) is open enough: Home makes no workspace.
        const home = p.sessionId === undefined && typeof p.cwd === "string" && resolve(p.cwd) === client?.homeProject ? client.homeProject : undefined;
        let { cwd, roots } = home !== undefined && !this.o.workspaces.has(home) ? { cwd: home, roots: [home] } : this.scope(p);
        // A file a Git listing showed redacted: the server knows where it is; it's confined as any path is.
        let target: string;
        if (p.gitToken !== undefined) {
            const rt = this.o.runtime(str(p.sessionId, "sessionId"));
            const where = rt.git.handles.where(p.gitToken);
            target = where.path;
            // Finder reveals a file of another worktree of the session's repository the Review pane listed, as the
            // window does for names it can see; an editor opens files in the session's folders only.
            if (def.style === "reveal" && where.root !== rt.ws.cwd) {
                const w = await sessionWorktree(rt.ws.cwd, where.root).catch(() => undefined);
                if (w && !w.current && w.real === where.root) ({ cwd, roots } = { cwd: w.real, roots: [w.real] });
            }
        } else {
            target = str(p.path, "path");
            // Space at a name's end is trimmed further down (expandPath), which would open its neighbour: "a " would
            // open "a". Where a file is named exactly so (the Files tab's), it's the one meant: space at the start
            // survives once the path is whole, and one that ends in it isn't opened.
            const loose = target.trim();
            if (loose !== target && !isAbsolute(loose) && !loose.startsWith("~") && existsSync(resolve(cwd, target))) {
                if (target !== target.trimEnd()) throw new RpcError("Invalid project path.", "invalid");
                target = resolve(cwd, target);
            }
        }
        const named = p.gitToken !== undefined ? "That file" : p.path;
        let t: ReturnType<typeof confinePath>;
        try {
            t = confinePath(target, cwd, roots);
        } catch (e) {
            // Its messages name the path.
            throw p.gitToken !== undefined ? redactedError(e) : e;
        }
        if (folder && !t.dir) throw new RpcError(`${named} isn't a folder`, "invalid");
        if (!folder && t.dir && def.style !== "reveal") throw new RpcError(`${named} is a folder`, "invalid");
        // The real location, so a symlink in the path can't be swapped after the
        // check. (A file or folder replaced in the moment between the check and
        // the editor opening it isn't caught: that needs the editor to take an
        // open handle, which none of these launchers do.)
        const argv = editorArgv(found, { path: t.real, line, col, folder });
        await this.o.launchEditor(argv);
        return { editor: def.name };
    }

    exist(p: Params<"fs.exists">): (string | null)[] {
        if (!Array.isArray(p.paths)) throw new RpcError("paths must be a list", "invalid");
        if (p.paths.length > 200) throw new RpcError("At most 200 paths at a time", "limit");
        const { cwd, roots } = this.scope(p);
        // Not linked: what the chosen editor (any, before one is chosen) would open as a project.
        const chosen = this.o.editor();
        const def = chosen ? editorById(chosen) : undefined;
        return p.paths.map((raw: unknown) => {
            try {
                const t = confinePath(checkPathInput(raw), cwd, roots);
                // The real file decides, as in fs.open: a link named like a solution may be a text file, and the other way round.
                return t.dir || opensAsProject(def, t.real) ? null : t.path;
            } catch {
                return null;
            }
        });
    }

    /**
     * An image file a reply links to, anywhere on this machine (the model can
     * read any file already, and showing one sends nothing out; mockups often
     * live in /tmp). Relative paths are the session's. Judged by its bytes,
     * never an SVG (it can carry script), and read as a regular file to a
     * bound, so a FIFO named like an image can't block the server.
     */
    async image(p: Params<"fs.image">): Promise<{ mediaType: string; data: string }> {
        const { cwd } = this.scope(p);
        const path = checkPathInput(p.path);
        let real: string;
        let dir: boolean;
        try {
            real = realpathSync(expandPath(path, cwd));
            dir = statSync(real).isDirectory();
        } catch {
            throw new RpcError(`${p.path} doesn't exist`, "not_found");
        }
        if (dir) throw new RpcError(`${p.path} is a folder`, "invalid");
        const r = await readRegular(real, MAX_SHOWN_IMAGE);
        if (!r) throw new RpcError(`${p.path} isn't a regular file that can be read`, "not_image");
        if (!r.buf) throw new RpcError(`${p.path} is too large to show (images up to ${MAX_SHOWN_IMAGE / 1024 / 1024} MB)`, "limit");
        const bytes = r.buf;
        const mediaType = sniffImage(bytes);
        if (!mediaType) throw new RpcError(`${p.path} isn't a PNG, JPEG, GIF or WebP image`, "not_image");
        return { mediaType, data: bytes.toString("base64") };
    }

    /** Go to file: the session's folder's files (the @-mention listing, folders left out) best matching the query. */
    async find(p: Params<"fs.files">): Promise<{ paths: string[] }> {
        const { cwd, roots } = this.scope(p);
        const query = typeof p.query === "string" ? p.query.slice(0, 256) : "";
        const limit = Math.max(1, Math.min(200, isInt(p.limit) ? p.limit : 50));
        const files = p.sessionId !== undefined ? this.o.runtime(p.sessionId).ws.files : this.o.workspaces.get(cwd)?.files;
        if (!files) throw new RpcError("That folder isn't open in Cavvy", "not_open");
        // Folders are in the listing too ("src/"): asked for more, so as many files are left.
        const found = (await files.searchSoon(query.trim(), limit * 2)).filter((f) => !f.endsWith("/"));
        // A link out of the session's folders, which the viewer would refuse, isn't offered.
        const opens = await Promise.all(found.map((f) => opensInside(f, cwd, roots)));
        return { paths: found.filter((_, i) => opens[i]).slice(0, limit) };
    }

    /** Search in project: in the session's folder, the window's last search stopped first. */
    async search(client: EngineClient, p: Params<"fs.search">): Promise<ProjectSearchResult> {
        const { cwd } = this.scope(p);
        const query = typeof p.query === "string" ? p.query : "";
        if (!query || query.length > 1000 || query.includes("\0") || query.includes("\n")) throw new RpcError("Search for 1 to 1,000 characters on one line", "invalid");
        this.searches.get(client)?.abort();
        const ctl = new AbortController();
        this.searches.set(client, ctl);
        let root: string;
        try {
            root = realpathSync(cwd);
        } catch {
            throw new RpcError("The session's folder is gone", "not_found");
        }
        try {
            const r = await searchProject(root, { query, caseSensitive: p.caseSensitive === true, wholeWord: p.wholeWord === true, regex: p.regex === true }, ctl.signal);
            return ctl.signal.aborted ? { ...r, cancelled: true } : r;
        } catch (e) {
            if (ctl.signal.aborted) return { files: [], matches: 0, truncated: false, via: "js", cancelled: true };
            throw new RpcError(e instanceof Error ? e.message : String(e), "invalid");
        } finally {
            if (this.searches.get(client) === ctl) this.searches.delete(client);
        }
    }
}

/**
 * Starts an editor's launcher and lets it run on its own. Launchers that hand
 * the file to a running editor exit at once; one that fails quickly (a broken
 * install) is reported, and one still running after a moment is the editor.
 */
export async function launchEditor(argv: string[]): Promise<void> {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
        proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv(), detached: true });
    } catch (e) {
        throw new RpcError(`Couldn't start ${basename(argv[0] ?? "")}: ${(e as Error).message}`);
    }
    const code = await Promise.race([proc.exited, Bun.sleep(1500).then(() => undefined)]);
    proc.unref();
    if (code !== undefined && code !== 0) throw new RpcError(`${basename(argv[0] ?? "")} exited with status ${code}`);
}
