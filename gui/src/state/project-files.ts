// The Files panel. A listing belongs to one project and one filter, a document to one path.
// Closing a branch or leaving the project disposes those reads. Drafts live longer, in file-panel.
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { FileContent } from "@shared/protocol";
import { dirOf } from "../lib/inspector";
import { app, connFor, handleFor, rpcFor, toast } from "./app";
import { changedOutside, refreshGitChanges, sessionReadReady } from "./changes";
import { afterFailure, filePanel, inProject, projectKey, sameList, unsaved } from "./file-panel";

export const FILES_PAGE = 200;
type Listing = { q: string; paths: string[]; error?: string };
type Document = { path: string; content?: FileContent; error?: string };

export function fileFilter() {
    const [query, setQuery] = createSignal("");
    const [filter, setFilter] = createSignal("");
    createEffect(on(query, (text) => {
        const q = text.trim();
        if (!q) return void setFilter("");
        const timer = setTimeout(() => setFilter(q), 100);
        onCleanup(() => clearTimeout(timer));
    }));
    return { query, setQuery, filter };
}

export function projectFiles(cwd: string, id?: string) {
    const key = projectKey(cwd, id);
    const panel = filePanel(key);
    const scope = { cwd, sessionId: id };
    const [again, setAgain] = createSignal(0);
    const refresh = () => void setAgain((n) => n + 1);
    const current = () => (id ? handleFor(id)?.view.state.cwd : app.homeCwd) === cwd && projectKey(cwd, id) === key;
    // A socket can be back before the session is. Hold the last answer until both are ready.
    const changed = createMemo(() => {
        const h = handleFor(id);
        if (!current() || (id ? !h || !sessionReadReady(h) : connFor(undefined) !== "open")) return;
        const s = h?.view.state;
        return `${s?.filesChanged} ${s?.edits} ${s?.busy} ${s?.sideChat?.status} ${changedOutside()} ${again()}`;
    });

    function reveal(dir: string) {
        panel.setExpanded((prev) => {
            const next = new Set(prev);
            for (let d = dir; d; d = dirOf(d.slice(0, -1))) next.add(d);
            return next.size === prev.size ? prev : next;
        });
    }
    function toggle(dir: string) {
        panel.setExpanded((prev) => {
            const next = new Set(prev);
            if (!next.delete(dir)) next.add(dir);
            return next;
        });
    }

    function directory(dir: string, query: () => string) {
        const [listed, setListed] = createSignal<Listing>();
        const [limit, setLimit] = createSignal(FILES_PAGE);
        const filter = () => dir ? "" : query();
        createEffect(on([filter, changed], ([q, stamp]) => {
            if (stamp === undefined) return;
            let live = true;
            onCleanup(() => { live = false; });
            const link = rpcFor(id);
            const held = listed()?.q === q ? listed() : undefined;
            const job = q ? link.call("fs.mentions", { cwd, query: q, limit: FILES_PAGE }) : link.call("fs.children", { cwd, dir });
            void job.then((paths) => {
                if (live && (!held || held.error || !sameList(held.paths, paths))) setListed({ q, paths });
            }, (e) => {
                if (live) setListed(afterFailure(held, e, (error) => ({ q, paths: [], error })));
            });
        }));
        const list = createMemo(() => listed()?.q === filter() ? listed() : undefined);
        return { list, limit, more: () => void setLimit((n) => n + FILES_PAGE) };
    }

    /** The phone can also open an absolute path reported by a tool. Outside this project only fs.read applies. */
    function document(path: () => string | undefined, given?: string) {
        const [file, setFile] = createSignal<Document>();
        const [requested, setRequested] = createSignal(0);
        const refresh = () => void setRequested((n) => n + 1);
        const loaded = createMemo(() => file()?.path === path() ? file() : undefined);
        const draft = createMemo(() => panel.drafts().get(path() ?? ""));
        createEffect(on([path, changed, requested], ([name, stamp]) => {
            if (!name || stamp === undefined) return;
            let live = true;
            onCleanup(() => { live = false; });
            const held = loaded();
            const have = held?.content && "rev" in held.content ? held.content.rev : undefined;
            const link = rpcFor(id);
            const outside = async (original: string) => ({ ...(await link.call("fs.read", { ...scope, path: original })), version: undefined, rev: undefined });
            void inProject(link, cwd, id, async () => {
                if (given && name.startsWith("/")) return outside(given);
                try {
                    return await link.call("fs.document", { ...scope, path: name, ...(have && { have }) });
                } catch (e) {
                    // A link to one of the session's other folders.
                    if (given && (e as { code?: string }).code === "outside") return outside(given);
                    throw e;
                }
            }, () => live && current()).then((r) => {
                if (live && r.kind !== "same") setFile({ path: name, content: r });
            }, (e) => {
                if (live) setFile(afterFailure(held, e, (error) => ({ path: name, error })));
            });
        }));
        const edit = () => {
            const name = path();
            const f = loaded()?.content;
            if (!name || draft() || f?.kind !== "text" || !f.version) return;
            // The editor uses LF. The server puts the file's line endings back.
            const original = f.text.replace(/\r\n/g, "\n");
            panel.update(name, { version: f.version, original, text: original });
        };
        const type = (name: string, text: string) => {
            const d = panel.drafts().get(name);
            if (d && !d.saving && name === path()) panel.update(name, { ...d, text });
        };
        const discard = (name: string) => {
            if (!panel.drafts().get(name)?.saving) panel.update(name);
        };
        // Swift's field can be one keystroke ahead of the last message from it.
        const save = async (text?: string) => {
            const name = path();
            const before = draft();
            if (!name || !before || before.saving || !current()) return false;
            const d = text === undefined ? before : { ...before, text };
            if (!unsaved(d)) {
                if (text !== undefined) discard(name);
                return false;
            }
            const pending = { ...d, saving: true, error: undefined };
            panel.update(name, pending);
            const link = rpcFor(id);
            try {
                await inProject(link, cwd, id, () => link.call("fs.save", { ...scope, path: name, version: d.version, text: d.text }), current);
            } catch (e) {
                if (panel.drafts().get(name) === pending) panel.update(name, { ...d, error: e instanceof Error ? e.message : String(e) });
                return false;
            }
            batch(() => {
                // Show the saved text immediately. Every mounted view reads it once for the new version.
                const f = loaded();
                if (f?.path === name && f.content?.kind === "text") {
                    const { version: _version, rev: _rev, ...rest } = f.content;
                    setFile({ path: name, content: { ...rest, text: d.text } });
                }
                if (panel.drafts().get(name) === pending) panel.update(name);
                refreshGitChanges();
            });
            toast("File saved", "success");
            return true;
        };
        return { loaded, refresh, draft, edit, type, save, discard, markdown: () => /\.(md|markdown|mdx)$/i.test(path() ?? "") };
    }
    return { panel, directory, reveal, toggle, document, refresh };
}
