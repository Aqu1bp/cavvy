// The project's files: its tree, a file shown or edited, and what's in them searched. The Files tab's own state
// (gui/src/state/file-panel.ts), so an edit begun is kept as the window keeps it.

import { batch, createEffect, createMemo, createSignal, mapArray, on, onCleanup } from "solid-js";
import type { ProjectSearchResult } from "@shared/protocol";
import { mentionOf } from "../../../../gui/src/lib/file-view";
import { dirOf, nameOf } from "../../../../gui/src/lib/inspector";
import { linePath } from "../../../../gui/src/lib/live-line";
import { app, handleFor, homeOn, rpcFor, toast, wasDeleted } from "../../../../gui/src/state/app";
import { openOutside, projectKey, unsaved } from "../../../../gui/src/state/file-panel";
import { FILES_PAGE, fileFilter, projectFiles } from "../../../../gui/src/state/project-files";
import { act } from "../act";
import { boxFor, typed } from "../composer";
import { copyText } from "../platform";
import { machineOfKey } from "../hub";
import { view } from "../view";
import { createProjectSearch, foundLine } from "../../../../gui/src/state/project-search";
import { words } from "../rows";

interface At {
    /** The session whose folder it is; none, the folder a new session would work in. */
    id?: string;
}
const cwdOf = (id?: string) => (id ? handleFor(id)?.view.state.cwd : app.homeCwd);
const folderOf = (id?: string) => {
    const cwd = cwdOf(id);
    return cwd && projectKey(cwd, id);
};

function openingError(id?: string) {
    if (!id) return;
    if (wasDeleted(id)) return "That session was deleted.";
    return app.opening?.id === id ? app.opening.error : undefined;
}

view<At>("files", ({ id }, key) => {
    const { query, setQuery, filter } = fileFilter();
    const folder = createMemo(() => folderOf(id));
    const tree = createMemo(on(folder, (at) => {
        if (!at) return;
        const files = projectFiles(cwdOf(id)!, id);
        // Swift displays one flat list. Keep a branch alive only while all of its parents are open.
        const wanted = () => {
            if (filter()) return [""];
            const open = files.panel.expanded();
            return ["", ...[...open].filter((dir) => {
                for (let d = dirOf(dir.slice(0, -1)); d; d = dirOf(d.slice(0, -1))) if (!open.has(d)) return false;
                return true;
            })];
        };
        const branches = mapArray(wanted, (dir) => [dir, files.directory(dir, filter)] as const);
        return { files, byDir: createMemo(() => new Map(branches())) };
    }));
    act({
        [`files.filter:${key}`]: (p) => void setQuery(p.text.trim()),
        [`files.toggle:${key}`]: (p) => tree()?.files.toggle(p.dir),
        [`files.reveal:${key}`]: (p) => batch(() => {
            setQuery("");
            tree()?.files.reveal(p.dir);
        }),
        [`files.more:${key}`]: (p) => tree()?.byDir().get(p.dir)?.more(),
        [`files.refresh:${key}`]: () => tree()?.files.refresh(),
    });
    return () => {
        const t = tree();
        const q = query();
        const rows: { path: string; name: string; d: number; folder?: true; open?: true; editing?: true; note?: string }[] = [];
        const branch = (dir: string, d: number) => {
            const b = t?.byDir().get(dir);
            const l = b?.list();
            if (!t || !b || !l || l.q !== q) return void rows.push({ path: `${dir}?`, name: "", d, note: "" });
            if (l.error || !l.paths.length) return void rows.push({ path: `${dir}?`, name: "", d, note: l.error ?? (q ? "No matches" : "Empty folder") });
            const limit = b.limit();
            for (const e of l.paths.slice(0, limit)) {
                const folder = e.endsWith("/");
                const open = folder && !q && t.files.panel.expanded().has(e);
                rows.push({ path: e, name: q ? e : nameOf(folder ? e.slice(0, -1) : e), d, folder: folder || undefined, open: open || undefined, editing: t.files.panel.drafts().has(e) || undefined });
                if (open) branch(e, d + 1);
            }
            if (l.paths.length > limit) rows.push({ path: `${dir}+`, name: "Show more", d, note: "more" });
        };
        if (t) branch("", 0);
        else rows.push({ path: "?", name: "", d: 0, note: openingError(id) ?? "" });
        const root = t?.byDir().get("")?.list();
        return { key, cwd: cwdOf(id), project: folder(), filter: q, rows, capped: Boolean(q && root?.q === q && root.paths.length === FILES_PAGE) || undefined };
    };
});

/** One file: its text, as Markdown or lines, or a picture; and the edit under way. */
view<At & { path: string; line?: number; project?: string }>("file", ({ id, path: given, line, project }, key) => {
    const [raw, setRaw] = createSignal(Boolean(line));
    const folder = createMemo(() => folderOf(id));
    // A file stays with the project it opened in, even if Home moves to a folder with the same path.
    let original = project;
    const open = createMemo(on(folder, (at) => {
        if (!at || (original && at !== original)) return;
        original = at;
        const cwd = cwdOf(id)!;
        const path = linePath(given, { cwd });
        const files = projectFiles(cwd, id);
        const box = machineOfKey(id === undefined ? homeOn() : (app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id))?.machine);
        const mac = box && !box.via && /^(darwin|macos)$/.test(box.platform) ? box.name : undefined;
        const doc = files.document(() => path, given);
        // Swift owns the text while editing. Send the starting copy once, including after leaving and coming back.
        type Edit = { original: string; saving?: boolean; error?: string; unsaved?: boolean };
        const editing = createMemo<Edit | undefined>((last) => {
            const d = doc.draft();
            if (!d) return;
            const dirty = unsaved(d) || undefined;
            if (last && last.unsaved === dirty && last.saving === d.saving && last.error === d.error) return last;
            return { original: last?.original ?? d.text, saving: d.saving, error: d.error, unsaved: dirty };
        });
        return { ...doc, editing, cwd, path, mac };
    }));
    act({
        [`file.raw:${key}`]: (p) => void setRaw(p.on),
        [`file.refresh:${key}`]: () => open()?.refresh(),
        [`file.edit:${key}`]: () => open()?.edit(),
        [`file.typed:${key}`]: (p) => { const f = open(); if (f) f.type(f.path, p.text); },
        [`file.discard:${key}`]: () => { const f = open(); if (f) f.discard(f.path); },
        [`file.save:${key}`]: (p) => open()?.save(p.text),
        async [`file.editor:${key}`]() {
            const f = open();
            if (f?.mac && await openOutside(f.cwd, id, f.path, line)) toast(`Opened on ${f.mac}`, "success");
        },
        async [`file.copyPath:${key}`]() {
            const f = open();
            if (f && await copyText(f.loaded()?.content?.path ?? f.path)) toast("Path copied", "success");
        },
    });
    return () => {
        const doc = open();
        if (!doc) {
            const error = original && folder() ? "That folder is no longer open." : openingError(id);
            return { key, loading: !error, error };
        }
        const { path, mac } = doc;
        const isMd = doc.markdown();
        const r = doc.loaded();
        const f = r?.content;
        const editing = doc.editing();
        const base = { key, path, name: nameOf(path), dir: dirOf(path).replace(/\/$/, ""), md: isMd || undefined, raw: raw() || undefined, loading: !r || undefined, error: r?.error, mac, editable: (f?.kind === "text" && Boolean(f.version)) || undefined };
        if (editing) return { ...base, editing };
        if (!f) return base;
        if (f.kind === "text") return { ...base, kind: "text", ...(isMd && !raw() ? { blocks: words({ session: id ?? "" }, f.text, { flow: true }) } : { text: f.text }) };
        if (f.kind === "image") return { ...base, kind: "image", type: f.mediaType, data: f.data };
        return { ...base, kind: f.kind, note: f.kind === "large" ? "File too large to display" : "Binary file" };
    };
});

// Swift holds the edits and the last reply. Sending the old files on every keystroke can cost more than the search.
view<At>("project-search", ({ id }, key) => {
    const project = createProjectSearch(200);
    onCleanup(project.cancel);
    const action = `search.ask:${key}`;
    const [answer, setAnswer] = createSignal<{ rev: number; project?: string; result?: ProjectSearchResult; error?: string }>({ rev: 0 });
    type Ask = { rev: number; query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean };
    const [ask, setAsk] = createSignal<Ask>();
    act({ [action]: ({ rev, query, caseSensitive, wholeWord, regex }) => void setAsk({ rev, query, caseSensitive, wholeWord, regex }) });
    // Panels can be opened before the chat. Hold the latest edit until its folder and connection are known.
    const folder = createMemo(() => folderOf(id));
    const problem = createMemo(() => folder() ? undefined : openingError(id));
    createEffect(on([ask, folder, problem], ([a, at, error], before) => {
        if (!a) return;
        const { rev, query, caseSensitive, wholeWord, regex } = a;
        if (!query.trim() || error) {
            project.cancel();
            setAnswer({ rev, error: query.trim() ? error : undefined });
            return;
        }
        if (before && (at !== before[1] || before[2])) {
            project.cancel();
            // The edit is still pending. Do not leave the previous folder's matches on screen.
            setAnswer({ rev: rev - 1 });
        }
        if (!at) return;
        const scope = id ? { sessionId: id } : { cwd: cwdOf(id) };
        project.search(rpcFor(id), { ...scope, query, caseSensitive, wholeWord, regex },
            (result, error) => setAnswer({ rev, project: at, result, error }));
    }));
    return () => {
        const { rev, result, error, project } = answer();
        return { action, rev, error, project, files: result?.files, matches: result?.matches, line: foundLine(result) };
    };
});

act({
    /** The file as an @-mention at the end of what's in the message box. */
    mention(p) {
        const b = boxFor(p.id);
        const had = b.draft.text();
        const next = `${had}${/\S$/.test(had) ? " " : ""}${mentionOf(p.path)} `;
        typed(p.id, next);
        b.setRev((n) => n + 1);
    },
});
